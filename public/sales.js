import { demoCall, demoLine, demoTrades } from './demo-calls.js';
import { estimateOpportunity } from './sales-math.js';

const byId = id => document.getElementById(id);
const pilot = byId('pilot-request');
const business = byId('shop');
const trade = byId('trade');
const scenario = byId('scenario');

// Use the same campaign allowlist as the pilot form. Only authored text
// reaches the page, and the original demo stays intact for direct visits.
function applySearchCopy() {
  if (typeof campaignAttribution !== 'function') return;
  const { source, variant } = campaignAttribution();
  if (source !== 'google_search') return;
  const params = new URLSearchParams(location.search);
  if (['utm_source', 'utm_medium', 'utm_campaign', 'variant'].some(key => params.getAll(key).length !== 1)) return;

  const copy = new Map([
    ['hvac', ['HVAC answering service', 'Fix the AC.', 'We’ll pick up.',
      'While you’re on a service call, our AI receptionist collects the service address, AC issue and best time to call back.']],
    ['plumbing', ['Plumbing answering service', 'Hands full?', 'We’ll answer.',
      'Under a sink when the phone rings? Our AI receptionist takes the address, plumbing issue and best time to call back.']],
    ['electrical', ['Answering service for electricians', 'Wiring a panel?', 'We’ll answer.',
      'Our AI receptionist takes calls about panel upgrades, generators and repairs. You get the site address and a callback number.']],
    ['roofing', ['Roofing answering service', 'On the roof?', 'We’ll pick up.',
      'After a storm, our AI receptionist asks about damage, takes the property address and collects inspection requests for your crew.']],
    ['home_services', ['AI answering service for contractors', 'Stay on the job.', 'We’ll answer.',
      'BookedRadar answers in your business name and collects the job details, address and best time for your team to call back.']],
    ['after_hours', ['After-hours answering service', 'Office closed?', 'We’ll answer.',
      'Keep daytime calls with your team. After closing, our AI receptionist takes the caller’s details and a preferred callback time.']],
    ['overflow', ['Overflow answering service', 'Line busy?', 'We’ll pick up.',
      'When a second call comes in, our AI receptionist can answer in your business name and collect the job details for a callback.']],
    ['missed_calls', ['Missed call answering service', 'Can’t pick up?', 'Get the details.',
      'Our AI receptionist asks what the caller needs, where the job is and when to call back. Hear a sample and see the note your team gets.']],
  ]).get(variant);
  if (!copy) return;
  const [service, first, second, detail] = copy;
  const kicker = document.querySelector('#demo .intro .kicker');
  const heading = document.querySelector('#demo .intro h1');
  const lead = document.querySelector('#demo .intro .lead');
  if (!kicker || !heading || !lead) return;
  const accent = document.createElement('span');
  accent.textContent = second;
  document.title = service + ' | BookedRadar';
  kicker.replaceChildren(...kicker.querySelectorAll('svg'), service);
  heading.replaceChildren(first, document.createElement('br'), accent);
  lead.textContent = detail;
}

function showPairs(dl, entries) {
  dl.replaceChildren();
  for (const [name, value] of entries) {
    if (!value) continue;
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = name;
    dd.textContent = value;
    dl.append(dt, dd);
  }
}

function estimate() {
  const missed = byId('missed');
  const value = byId('value');
  const rate = byId('rate');
  const money = n => n.toLocaleString('en-US', { style:'currency', currency:'USD', minimumFractionDigits:0, maximumFractionDigits:2 });
  function update() {
    const count = missed.valueAsNumber, price = value.valueAsNumber, percent = rate.valueAsNumber;
    const example = estimateOpportunity(count, percent, price);
    byId('rate-label').textContent = percent + '%';
    rate.setAttribute('aria-valuetext', percent + ' percent');
    const valid = example && value.validity.valid && missed.validity.valid;
    byId('amount').textContent = valid ? money(example.gross) : '—';
    byId('formula').textContent = valid
      ? count.toLocaleString('en-US') + ' missed calls × ' + percent + '% = ' + example.jobs.toLocaleString('en-US') +
        (example.jobs === 1 ? ' job at ' : ' jobs at ') + money(price) + ' each'
      : 'Enter 0–100,000 whole calls and a job value from $0 to $1,000,000, with up to two decimal places.';
  }
  for (const el of [missed, value, rate]) el.addEventListener('input', update);
  update();
}

// Published fictional calls. The MP3, caption times and callback note belong
// together. Keep this path independent of form data and practice variants.
const recordings = {
  HVAC: {
    shop: 'Demo HVAC', title: 'AC won’t cool', service: 'AC repair',
    url: 'https://music.wixstatic.com/mp3/a357f9_c2c518a30a7a491c85331fb3e8ee8fef.mp3',
    cues: [0.0, 4.03, 8.755, 11.515, 14.275, 15.685, 17.975, 20.455, 26.325],
    request: 'My AC is running, but the air coming out is warm.',
    question: 'Is the whole house warm, or just one room?',
    reply: 'The whole place. It started this morning.',
    notes: 'Whole home warm since this morning',
  },
  Plumbing: {
    shop: 'Demo Plumbing & Drain', title: 'Slow kitchen drain', service: 'Kitchen drain service',
    url: 'https://music.wixstatic.com/mp3/a357f9_ca88dcbcdf204caea22d664c5b325ac6.mp3',
    cues: [0.0, 3.59, 7.545, 9.605, 12.345, 13.755, 16.045, 18.525, 24.395],
    request: 'My kitchen sink takes forever to drain.',
    question: 'Are any other drains running slowly?',
    reply: 'Just the kitchen. The bathrooms are fine.',
    notes: 'Kitchen only, bathrooms draining normally',
  },
  Electrical: {
    shop: 'Demo Electric & Generator', title: 'Standby generator quote', service: 'Generator estimate',
    url: 'https://music.wixstatic.com/mp3/a357f9_e94624bbc7c847b8a2281acc09d0d6a0.mp3',
    cues: [0.0, 3.83, 7.835, 10.415, 14.125, 15.535, 17.825, 20.305, 26.175],
    request: 'I’d like an estimate for a standby generator.',
    question: 'What would you like to keep running during a power outage?',
    reply: 'The fridge and the AC mostly. We don’t need the whole house.',
    notes: 'Priorities are refrigeration and AC, partial coverage',
  },
  Roofing: {
    shop: 'Demo Roofing & Storm', title: 'Shingles after a storm', service: 'Storm inspection',
    url: 'https://music.wixstatic.com/mp3/a357f9_55a289450ee04197b93133b9c23815a8.mp3',
    cues: [0.0, 3.47, 7.275, 9.195, 12.965, 14.375, 16.665, 19.145, 25.015],
    request: 'I found shingles in the yard after the storm.',
    question: 'Is any water getting into the house?',
    reply: 'No, it’s dry inside. The missing shingles are over the porch.',
    notes: 'Dry inside, missing shingles above porch',
  },
  Other: {
    shop: 'Demo Home Services', title: 'Rental property repair', service: 'Gate repair',
    url: 'https://music.wixstatic.com/mp3/a357f9_7a750825168d48c09e605a87c2493e74.mp3',
    cues: [0.0, 3.47, 7.445, 8.895, 12.095, 13.505, 15.795, 18.275, 24.145],
    request: 'The front gate at my rental property is stuck.',
    question: 'Who can let the crew in?',
    reply: 'My tenant can meet them on Fridays. Call me first.',
    notes: 'Contact owner first, tenant available Fridays',
  },
};

function recordedCall(industry) {
  const sample = recordings[industry];
  return {
    title: sample.title, url: sample.url, cues: sample.cues,
    turns: [
      'Thanks for calling ' + sample.shop + '. How can I help you today?',
      'Hi, this is Alex. ' + sample.request,
      sample.question, sample.reply,
      'What’s the service address?', '42 Willow Lane, in Beaumont.',
      'And what’s the best number and time to call you back?',
      '409-555-0146. Before three today, please.',
      'Thanks, Alex. I’ve got 42 Willow Lane, and the number ending in 0146. You’d like a call before three today. Our office will confirm any visit.',
    ].map((text, i) => ({ role: i % 2 ? 'caller' : 'agent', text })),
    ticket: {
      name: 'Alex', phone: '409-555-0146', location: '42 Willow Lane, Beaumont',
      service: sample.service, window: 'Before 3 today', notes: sample.notes,
    },
  };
}

function samplePlayer() {
  const play = byId('play'), audio = byId('audio'), wave = byId('wave');
  const synth = window.speechSynthesis;
  const soundStatus = byId('sound-status');
  const openRecording = byId('open-recording'), practice = byId('practice-toggle');
  const ticket = byId('ticket'), transcript = byId('transcript');
  const bars = Array.from({length:72}, (_, i) => {
    const bar = document.createElement('i');
    const pulse = x => Math.exp(-(((i - x) / 5) ** 2));
    const envelope = .42 * pulse(10) + .98 * pulse(25) + .68 * pulse(40) + .81 * pulse(53) + .32 * pulse(64);
    bar.style.setProperty('--amplitude', 6 + envelope * (51 + 42 * Math.sin(i * 71) ** 2) + '%');
    bar.style.setProperty('--delay', (-i * .127) + 's');
    bar.style.setProperty('--tone', 'hsl(' + (170 + i * .7) + ' 86% 72%)');
    wave.append(bar);
    return bar;
  });
  const variants = new Map();
  let current, step = 0, playing = false, muted = false, timer, version = 0;
  let recording;
  let ownsSpeech = false, voiceFailed = false;
  const practiceIndex = () => scenario.value === '1' ? 1 : 0;
  function localVoices() {
    try { return synth?.getVoices?.().filter(v => v.localService && /^en[-_]/i.test(v.lang)) || []; }
    catch { return []; }
  }
  function speaker(turn) {
    if (turn.role === 'caller') return 'Caller';
    return current.url ? 'Marin · AI receptionist' : 'Receptionist · Practice';
  }

  function toggle(block, show) {
    block.hidden = !show;
    const trigger = byId(block.id + '-button');
    trigger.setAttribute('aria-expanded', String(show));
    if (block === transcript) trigger.textContent = show ? 'Hide transcript' : 'Read transcript';
  }
  function render(variant) {
    current = scenario.value === 'recording' ? recordedCall(trade.value)
      : demoCall(trade.value, business.value, practiceIndex(), variant);
    byId('call-mode').textContent = current.url ? 'Recorded sample' : 'Device voices';
    practice.textContent = current.url ? 'Practice with device voices' : 'Back to Marin’s recording';
    if (current.url) openRecording.href = current.url;
    else openRecording.removeAttribute('href');
    transcript.replaceChildren();
    for (const turn of current.turns) {
      const p = document.createElement('p');
      const label = document.createElement('strong');
      label.textContent = speaker(turn);
      p.append(label, document.createTextNode(turn.text));
      transcript.append(p);
    }
    const t = current.ticket;
    byId('note-job').textContent = t.service;
    byId('note-name').textContent = t.name;
    byId('note-window').textContent = t.window;
    byId('dispatch').hidden = false;
    showPairs(ticket.querySelector('dl'), [
      ['Caller',t.name], ['Number',t.phone], ['Location',t.location], ['Request',t.service],
      ['Priority',t.urgency], ['Call back',t.window], ['Notes',t.notes],
    ]);
    displayTurn();
  }
  function displayTurn() {
    const turn = current.turns[step];
    byId('speaker').textContent = speaker(turn);
    byId('spoken').textContent = turn.text;
    bars.forEach((el, i) => el.classList.toggle('done', i / bars.length < step / current.turns.length));
  }
  function stop(label) {
    playing = false;
    version++;
    clearTimeout(timer);
    recording?.pause();
    if (ownsSpeech) synth.cancel();
    ownsSpeech = false;
    play.closest('.player').classList.remove('playing');
    byId('play-text').textContent = label;
    soundStatus.textContent = '';
  }
  function complete() {
    step = current.turns.length;
    stop('Play again');
    bars.forEach(el => el.classList.add('done'));
    soundStatus.textContent = 'Call complete. See the callback details below.';
    toggle(ticket, true);
  }
  function recordingStatus() {
    soundStatus.textContent = muted ? 'Muted · Tap the speaker for sound' : 'Playing a fictional call with Marin';
  }
  function playRecording() {
    const run = ++version;
    const active = () => run === version && playing;
    openRecording.hidden = true;
    function failed() {
      if (!active()) return;
      stop('Retry sample');
      recording = null;
      step = 0;
      displayTurn();
      soundStatus.textContent = 'Audio unavailable. Read the transcript or open the recording directly.';
      openRecording.hidden = false;
    }
    function waiting() {
      if (!active()) return;
      soundStatus.textContent = 'Loading recording…';
      clearTimeout(timer);
      timer = setTimeout(failed, 12000);
    }
    try {
      // No media request until a visitor presses Play. Resume the same clip.
      recording ??= new Audio(current.url);
      recording.muted = muted;
      recording.onwaiting = waiting;
      recording.onerror = failed;
      recording.onplaying = () => {
        if (!active()) return;
        clearTimeout(timer);
        recordingStatus();
      };
      recording.ontimeupdate = () => {
        if (!active()) return;
        const next = current.cues.filter(t => recording.currentTime >= t).length - 1;
        if (next >= 0 && step !== next) {
          step = next;
          displayTurn();
        }
      };
      recording.onpause = () => {
        if (active() && recording.paused && !recording.ended) stop('Resume call');
      };
      recording.onended = () => { if (active()) complete(); };
      waiting();
      recording.play()?.catch(failed);
    } catch { failed(); }
  }
  function speak() {
    const run = ++version;
    displayTurn();
    const {role, text} = current.turns[step];
    function advance() {
      if (run !== version || !playing) return;
      clearTimeout(timer);
      ownsSpeech = false;
      if (++step < current.turns.length) speak();
      else complete();
    }
    const voices = localVoices();
    function captions() {
      soundStatus.textContent = muted ? 'Muted · Playing captions' : 'Playing captions. No local English voice is available.';
      timer = setTimeout(advance, Math.max(2300, text.split(/\s+/).length * 345));
    }
    if (muted || !voices.length || voiceFailed || !window.SpeechSynthesisUtterance) return captions();
    soundStatus.textContent = 'Fictional call · Read aloud by this device';
    const voice = new SpeechSynthesisUtterance(text.replace(/\d{3}-\d{3}-\d{4}|\b\d{4}\b/g, n => n.split('').join(' ')));
    voice.voice = voices[role === 'agent' || voices.length === 1 ? 0 : 1];
    voice.rate = role === 'agent' ? 1.02 : .98;
    voice.pitch = role === 'agent' ? 1.04 : .91;
    voice.onend = advance;
    const failed = () => {
      if (run !== version || !playing || voiceFailed) return;
      clearTimeout(timer);
      voiceFailed = true;
      ownsSpeech = false;
      voice.onend = voice.onerror = null;
      synth.cancel();
      captions();
    };
    voice.onerror = failed;
    timer = setTimeout(failed, 28000);
    ownsSpeech = true;
    try { synth.speak(voice); } catch { failed(); }
  }
  function choose() {
    stop('Play sample');
    recording = null;
    step = 0;
    openRecording.hidden = true;
    toggle(ticket, false);
    toggle(transcript, false);
    render(variants.get(trade.value + practiceIndex()));
  }
  function options() {
    const selected = pilot.elements.trade.value;
    byId('detail-label').textContent = selected ? selected + ' · Edit details' : 'Add business details';
    const recorded = document.createElement('optgroup'), exercises = document.createElement('optgroup');
    recorded.label = 'Marin · Recorded sample';
    recorded.append(new Option(recordings[trade.value].title, 'recording'));
    exercises.label = 'Practice · Device voices';
    exercises.append(...[0,1].map(i => new Option(demoCall(trade.value, '', i).title, String(i))));
    scenario.replaceChildren(recorded, exercises);
    choose();
  }
  // Selection can arrive during the greeting. Never change an exchange in flight.
  async function personalize() {
    const key = trade.value + practiceIndex();
    if (variants.has(key)) return;
    variants.set(key, null);
    try {
      const response = await fetch('/api/v1/public/sales-demo', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({trade:trade.value, scenario:practiceIndex()}),
        signal:AbortSignal.timeout(4200),
      });
      if (!response.ok) return;
      const data = await response.json();
      if (data.ok && data.variant) {
        variants.set(key,data.variant);
        if (!current.url && key === trade.value + practiceIndex() && step === 0) render(data.variant);
      }
    } catch { /* The authored example remains available offline. */ }
  }
  play.addEventListener('click', () => {
    if (playing) return stop('Resume call');
    if (step >= current.turns.length) choose();
    if (!current.url && step === 0) personalize();
    playing = true;
    play.closest('.player').classList.add('playing');
    byId('play-text').textContent = 'Pause';
    if (current.url) playRecording();
    else speak();
  });
  practice.addEventListener('click', () => {
    scenario.value = current.url ? '0' : 'recording';
    choose();
  });
  audio.addEventListener('click', () => {
    muted = !muted;
    voiceFailed = false;
    audio.setAttribute('aria-pressed', String(muted));
    audio.setAttribute('aria-label', muted ? 'Unmute demo' : 'Mute demo');
    if (recording) {
      recording.muted = muted;
      if (playing) recordingStatus();
    } else if (playing) {
      stop('Resume call');
      play.click();
    }
  });
  const phoneGuide = byId('phone-guide');
  const dialog = byId('phone-dialog');
  phoneGuide.hidden = typeof dialog.showModal !== 'function';
  phoneGuide.addEventListener('click', () => {
    const line = demoLine(trade.value, practiceIndex());
    if (!line) return;
    if (playing) stop('Resume call');
    const dial = byId('dial-demo');
    const industry = trade.value === 'Other' ? 'Home services' : trade.value;
    byId('phone-heading').textContent = industry + ' demo';
    byId('phone-prompt').textContent = '“' + line.prompt + '”';
    dial.textContent = 'Call ' + line.display;
    dial.href = 'tel:' + line.number;
    dialog.showModal();
  });
  byId('phone-close').addEventListener('click', () => dialog.close());
  byId('note-cta').addEventListener('click', () => {
    if (!pilot.hidden && !pilot.elements.trade.value) {
      pilot.elements.trade.value = trade.value;
      byId('detail-label').textContent = trade.value + ' · Edit details';
    }
  });
  for (const block of [transcript,ticket]) byId(block.id + '-button').addEventListener('click',()=>toggle(block, block.hidden));
  window.addEventListener('pagehide',()=>stop('Play sample'));
  document.addEventListener('visibilitychange',()=>{ if (document.hidden && playing) stop('Resume call'); });
  document.querySelectorAll('a[href="#pilot"],a[href="#estimate"]').forEach(a=>a.addEventListener('click',()=>{
    if (playing) stop('Resume call');
  }));
  business.addEventListener('input', () => {
    if (!pilot.hidden) pilot.elements.business.value = business.value;
    if (!current.url) choose();
  });
  trade.addEventListener('change', () => {
    if (!pilot.hidden) pilot.elements.trade.value = trade.value;
    options();
  });
  pilot.elements.trade.addEventListener('change', () => {
    trade.value = demoTrades.includes(pilot.elements.trade.value) ? pilot.elements.trade.value : 'Other';
    options();
  });
  pilot.elements.business.addEventListener('input', () => {
    business.value = pilot.elements.business.value;
    if (!current.url) choose();
  });
  scenario.addEventListener('change', choose);
  // Links may suggest a trade, never put a name, phone or email in a URL.
  const preset = new URLSearchParams(location.search).get('trade')?.toLowerCase();
  const chosen = demoTrades.find(t => t.toLowerCase() === preset);
  if (chosen) trade.value = pilot.elements.trade.value = chosen;
  options();
  practice.hidden = false;
  play.disabled = false;
}

function pilotOptions() {
  const coverage = pilot.elements.pilotCoverage;
  const options = byId('coverage-choice').querySelectorAll('button');
  byId('coverage-choice').hidden = false;
  for (const button of options) {
    button.addEventListener('click', () => {
      coverage.value = coverage.value === button.value ? '' : button.value;
      coverage.disabled = !coverage.value;
      for (const option of options) {
        option.setAttribute('aria-pressed', String(option.value === coverage.value));
      }
    });
  }

  const emailLink = byId('request-email');
  function refreshEmail() {
    const company = pilot.elements.business.value.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ').trim();
    const subject = 'BookedRadar pilot request' + (company ? ' - ' + company : '');
    const body = 'PILOT\r\n\r\nPlease email me about trying BookedRadar' +
      (company ? ' for ' + company : '') + '.';
    emailLink.href = 'mailto:randy@bookedradar.com?subject=' + encodeURIComponent(subject) +
      '&body=' + encodeURIComponent(body);
  }
  pilot.elements.business.addEventListener('input', refreshEmail);
  business.addEventListener('input', refreshEmail);
  refreshEmail();
}

function setupFlow() {
  const panel = byId('setup'), form = byId('setup-form'), open = byId('setup-open');
  const fields = form.elements, review = byId('setup-review'), send = byId('send-setup');
  const status = byId('setup-status');
  const labels = {
    first_name:'Contact', business_name:'Business', email:'Email', contact_preference:'Follow up by',
    phone:'Phone',business_type:'Trade',service_area:'Area',business_hours:'Hours',services:'Services',
    coverage:'Coverage',urgent_contact:'Transfers',urgent_definition:'Urgency',anything_else:'Instructions',
  };
  let pending, locked = false, received, draft, rejected;
  const transferNumber = /^\+?1?[ .-]?\(?[2-9]\d{2}\)?[ .-]?[2-9]\d{2}[ .-]?\d{4}$/;
  const reuse = byId('reuse-phone');
  function updateReuse() {
    reuse.hidden = fields.phone.disabled || !transferNumber.test(fields.phone.value.trim()) ||
      Boolean(fields.urgent_contact.value.trim());
  }
  reuse.addEventListener('click', () => {
    if (reuse.hidden) return;
    fields.urgent_contact.value = fields.phone.value.trim();
    fields.urgent_contact.setCustomValidity('');
    updateReuse();
    fields.urgent_contact.focus();
  });
  fields.phone.addEventListener('input', updateReuse);
  fields.urgent_contact.addEventListener('input', updateReuse);
  function phoneChoice() {
    const phone = fields.contact_preference.value === 'phone';
    fields.phone.disabled = !phone;
    fields.phone.required = phone;
    byId('setup-phone-field').hidden = !phone;
    updateReuse();
  }
  function start() {
    if (!received || !panel.hidden) return;
    const source = {first_name:'name', business_name:'business', email:'email', contact_preference:'contactPreference', phone:'phone',
      business_type:'trade', service_area:'serviceArea', business_hours:'businessHours', services:'services',
      coverage:'pilotCoverage'};
    for (const [key, origin] of Object.entries(source)) fields[key].value = received[origin] || '';
    phoneChoice();
    panel.hidden = form.hidden = false;
    byId('offer-setup').hidden = open.hidden = true;
    byId('setup-title').focus();
    panel.scrollIntoView();
  }
  // Only enable setup after the original CRM handler confirms receipt.
  pilot.addEventListener('submit', () => {
    if (!byId('submit-request').disabled) pending = Object.fromEntries(new FormData(pilot));
  }, true);
  new MutationObserver(() => {
    if (!byId('success').hidden && byId('success').dataset.receipt === 'new' && pending && !received) {
      received = pending;
      byId('offer-setup').hidden = open.hidden = false;
    }
  }).observe(byId('success'), { attributes:true, attributeFilter:['hidden'] });
  open.addEventListener('click',start);
  fields.contact_preference.addEventListener('change', phoneChoice);
  for (const el of form.querySelectorAll('input,textarea')) el.addEventListener('input', () => el.setCustomValidity(''));
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (locked) return;
    for (const el of form.querySelectorAll('[required]')) {
      if (!el.value.trim()) {
        el.setCustomValidity('Please complete this field.');
        el.reportValidity();
        return;
      }
    }
    const number = fields.urgent_contact.value.trim();
    if (!transferNumber.test(number)) {
      fields.urgent_contact.setCustomValidity('Enter one US number with area code and no extension.');
      return fields.urgent_contact.reportValidity();
    }
    draft = Object.fromEntries([...new FormData(form)].map(([k,v])=>[k,v.trim()]));
    if (rejected === JSON.stringify(draft)) {
      status.textContent = 'Change the rejected details before reviewing again. Email Randy if you need help.';
      status.focus();
      return;
    }
    send.disabled = false;
    showPairs(byId('setup-summary'),Object.entries(labels).map(([k,v])=>[v,draft[k]]));
    form.hidden = true;
    review.hidden = false;
    status.textContent = '';
    review.querySelector('h3').focus();
  });
  function edit() {
    if (locked) return;
    form.hidden = false;
    review.hidden = true;
    byId('setup-title').focus();
  }
  byId('edit-setup').addEventListener('click',edit);
  send.addEventListener('click', async () => {
    if (!draft || locked || send.disabled || review.hidden) return;
    locked = true;
    send.disabled = byId('edit-setup').disabled = true;
    status.textContent = 'Submitting your setup details…';
    const {company_url, ...setupAnswers} = draft;
    try {
      const response = await fetch('/api/v1/public/proof-pilot', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({inquiryType:'setup',setupAnswers,company_url}),
        signal:AbortSignal.timeout(20000),
      });
      if (response.status === 400) {
        locked = false;
        rejected = JSON.stringify(draft);
        byId('edit-setup').disabled = false;
        status.textContent = 'Check your email, contact and transfer numbers. Edit your answers before trying again.';
        return;
      }
      const result = await response.json();
      if (!response.ok || result.ok !== true) throw new Error('unconfirmed');
      status.textContent = '';
      review.hidden = true;
      byId('next-message').textContent = result.duplicate
        ? 'These answers were already on file. Email Randy if you need to change them.'
        : setupAnswers.contact_preference === 'phone' ? 'You asked for a setup call.' : 'We’ll contact you by email only.';
      byId('setup-saved').hidden = false;
      byId('setup-saved').focus();
      form.reset();
      draft = pending = received = rejected = null;
    } catch {
      status.textContent = 'Receipt is uncertain. Please email randy@bookedradar.com to check before submitting again. Your answers remain above.';
    }
  });
}
setupFlow();
estimate();
samplePlayer();
pilotOptions();
applySearchCopy();

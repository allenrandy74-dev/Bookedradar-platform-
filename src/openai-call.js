const API_BASE = "https://api.openai.com/v1";

// An idle timeout asks Realtime to generate a new response without caller speech.
export const SPEECH_TURN_DETECTION = Object.freeze({
  type: "server_vad",
  threshold: 0.7,
  prefix_padding_ms: 300,
  // Leave room for short pauses between groups of digits.
  silence_duration_ms: 1500,
  create_response: true,
  interrupt_response: true,
});
export const CONVERSATION_TURN_DETECTION = Object.freeze({
  ...SPEECH_TURN_DETECTION,
  idle_timeout_ms: 10000,
});
export const INPUT_NOISE_REDUCTION = Object.freeze({ type: "near_field" });

function authHeaders(apiKey) {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
}

async function checkedFetch(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(8000) });
  const text = await response.text();

  if (!response.ok) {
    throw new Error(
      `OpenAI call-control request failed (${response.status}): ${text || response.statusText}`
    );
  }

  return text ? JSON.parse(text) : null;
}

export async function acceptRealtimeCall({
  apiKey,
  callId,
  model,
  instructions,
  voice,
  tools,
  turnDetection = CONVERSATION_TURN_DETECTION,
  inputTranscription = null,
}) {
  const body = {
    type: "realtime",
    model,
    instructions,
    audio: {
      input: {
        noise_reduction: { ...INPUT_NOISE_REDUCTION },
        turn_detection: { ...turnDetection, interrupt_response: false },
        ...(inputTranscription ? { transcription: inputTranscription } : {}),
      },
      output: {
        voice,
      },
    },
    tools,
    tool_choice: "auto",
  };

  return checkedFetch(
    `${API_BASE}/realtime/calls/${encodeURIComponent(callId)}/accept`,
    {
      method: "POST",
      headers: authHeaders(apiKey),
      body: JSON.stringify(body),
    }
  );
}

export async function referRealtimeCall({ apiKey, callId, targetUri }) {
  return checkedFetch(
    `${API_BASE}/realtime/calls/${encodeURIComponent(callId)}/refer`,
    {
      method: "POST",
      headers: authHeaders(apiKey),
      body: JSON.stringify({ target_uri: targetUri }),
    }
  );
}

export async function hangupRealtimeCall({ apiKey, callId }) {
  return checkedFetch(
    `${API_BASE}/realtime/calls/${encodeURIComponent(callId)}/hangup`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
    }
  );
}


export async function rejectRealtimeCall({
  apiKey,
  callId,
  statusCode = 404,
}) {
  return checkedFetch(
    `${API_BASE}/realtime/calls/${encodeURIComponent(callId)}/reject`,
    {
      method: "POST",
      headers: authHeaders(apiKey),
      body: JSON.stringify({ status_code: statusCode }),
    }
  );
}

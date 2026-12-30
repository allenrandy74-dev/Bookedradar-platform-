const form = document.getElementById("pilot-request");
const preference = document.getElementById("contact-preference");
const emailChoice = document.getElementById("email-choice");
const emailField = document.getElementById("email-field");
const pilotEmail = document.getElementById("pilot-email");
const phoneField = document.getElementById("phone-field");
const phone = document.getElementById("phone");
const submit = document.getElementById("submit-request");
const status = document.getElementById("status");
const success = document.getElementById("success");
const confirmation = document.getElementById("confirmation");
let sending = false;
let receiptUncertain = false;
const REQUEST_TIMEOUT_MS = 20000;
const submitLabel = submit.textContent;
let rejectedBody;
let received = false;

// Accept only campaign labels we issue. Never pass search queries, click IDs or
// arbitrary URL parameters to the CRM or to a tag manager.
function campaignAttribution() {
  const params = new URLSearchParams(location.search);
  const variant = params.get("variant");
  if (params.get("utm_source") !== "google" || params.get("utm_medium") !== "cpc" ||
      params.get("utm_campaign") !== "us_search_pilot" ||
      !["hvac", "plumbing", "electrical", "roofing", "home_services", "after_hours", "overflow", "missed_calls"].includes(variant)) {
    return {};
  }
  return { source: "google_search", variant };
}

// No tag, cookie or third-party request is needed for signup. The optional
// destination comes only from a new server receipt, never from the query.
function recordNewRequest(attribution, destination) {
  try {
    window.dataLayer ??= [];
    window.dataLayer.push({ event: "br_pilot_request", ...attribution });
    if (attribution.source === "google_search" && typeof destination === "string" &&
        /^AW-\d{6,15}\/[A-Za-z0-9_-]{8,80}$/.test(destination) && measurableClick()) {
      offerMeasurement(destination);
    }
  } catch {
    // A broken tag must never change the submission outcome.
  }
}

// Google reads the page URL. Skip the tag entirely on unexpected parameters,
// ambiguous labels or browser opt-outs. Never copy a click ID into the CRM.
function measurableClick() {
  if (window.navigator.globalPrivacyControl || window.navigator.doNotTrack === "1" ||
      location.pathname !== "/dashboard/signup.html" || !location.origin.startsWith("https://") ||
      !["", "#demo", "#estimate", "#how", "#pilot"].includes(location.hash)) return false;
  const params = new URLSearchParams(location.search);
  if (campaignAttribution().source !== "google_search") return false;
  const labels = ["utm_source", "utm_medium", "utm_campaign", "variant"];
  const ids = ["gclid", "gbraid", "wbraid"];
  for (const [key, value] of params) {
    if (params.getAll(key).length !== 1) return false;
    if (labels.includes(key)) continue;
    if (key === "trade" && ["hvac", "plumbing", "electrical", "roofing", "other"].includes(value)) continue;
    if (["gad_source", "gad_campaignid"].includes(key) && /^\d{1,24}$/.test(value)) continue;
    if (!ids.includes(key) || !/^[A-Za-z0-9_.-]{6,512}$/.test(value)) return false;
  }
  return ids.some(key => params.has(key));
}

function offerMeasurement(destination) {
  const choice = document.getElementById("ad-choice");
  const note = document.getElementById("ad-choice-status");
  let decided = false;
  function decide(allow) {
    if (decided) return;
    decided = true;
    choice.hidden = true;
    note.hidden = false;
    note.textContent = "Ad measurement skipped.";
    if (!allow) return;
    try {
      if (!measurableClick()) return;
      const tagId = destination.split("/")[0];
      function gtag() { window.dataLayer.push(arguments); }
      gtag("consent", "default", { ad_storage: "denied", analytics_storage: "denied",
        ad_user_data: "denied", ad_personalization: "denied" });
      gtag("consent", "update", { ad_storage: "granted", ad_user_data: "granted" });
      gtag("js", new Date());
      gtag("config", tagId, { send_page_view: false, allow_enhanced_conversions: false,
        allow_ad_personalization_signals: false, page_referrer: "" });
      gtag("event", "conversion", { send_to: destination });
      const script = document.createElement("script");
      script.async = true;
      script.referrerPolicy = "no-referrer";
      script.src = "https://www.googletagmanager.com/gtag/js?id=" + tagId;
      document.head.append(script);
      note.textContent = "You allowed measurement of this request.";
    } catch {
      // Optional measurement cannot invalidate a receipt or replay a request.
    }
  }
  document.getElementById("ad-no").addEventListener("click", () => decide(false));
  document.getElementById("ad-yes").addEventListener("click", () => decide(true));
  choice.hidden = false;
}

// Only these field errors are returned before the server reserves a request.
// A generic failure (even another 400) cannot prove that no write occurred.
const corrections = new Map([
  ["name_business_required", ["name", "Enter your name and business name."]],
  ["email_or_phone_required", ["contact", "Enter the contact detail you selected."]],
  ["invalid_email", ["email", "Check your email address and try again."]],
  ["email_required_for_email_followup", ["email", "Enter your email address."]],
  ["invalid_phone", ["phone", "Check your phone number or choose email only."]],
  ["phone_required_for_phone_followup", ["phone", "Enter a phone number or choose email only."]],
]);

// A timeout only means receipt is unknown. It does not undo a server-side write.
async function sendRequest(body) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetch("/api/v1/public/proof-pilot", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        const result = await response.json();
        if (response.status === 400 && result?.ok === false && corrections.has(result.error)) {
          return { correction: corrections.get(result.error) };
        }
        if (![200, 201].includes(response.status) || result?.ok !== true) throw new Error("submission_not_confirmed");
        return { result, created: response.status === 201 && !result.duplicate };
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("submission_timeout"));
          controller.abort();
        }, REQUEST_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function updateContactChoice() {
  // Disabled controls are omitted from both the request and optional setup.
  const wantsCall = preference.checked;
  emailField.hidden = wantsCall;
  pilotEmail.disabled = wantsCall;
  pilotEmail.required = !wantsCall;
  phoneField.hidden = !wantsCall;
  phone.disabled = !wantsCall;
  phone.required = wantsCall;
  phone.setCustomValidity("");
}
preference.addEventListener("change", updateContactChoice);
emailChoice.addEventListener("change", updateContactChoice);
window.addEventListener("pageshow", updateContactChoice);
phone.addEventListener("input", () => phone.setCustomValidity(""));
updateContactChoice();
// Keep personal details out of a default GET submission if JavaScript fails.
form.hidden = false;

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (received || sending || receiptUncertain) return;
  updateContactChoice();
  if (!form.reportValidity()) return;
  if (preference.checked && !/^\d{7,15}$/.test(phone.value.replace(/\D/g, ""))) {
    phone.setCustomValidity("Enter your phone number with area code.");
    phone.reportValidity();
    return;
  }
  const attribution = campaignAttribution();
  const body = { ...Object.fromEntries(new FormData(form).entries()), ...attribution };
  const serialized = JSON.stringify(body);
  if (serialized === rejectedBody) { status.focus(); return; }
  sending = true;
  submit.disabled = true;
  submit.textContent = "Sending your request…";
  try {
    status.textContent = "";
    const { result, correction, created } = await sendRequest(body);
    if (correction) {
      rejectedBody = serialized;
      const [field, message] = correction;
      status.textContent = message;
      const input = field === "contact" ? (preference.checked ? phone : pilotEmail)
        : form.elements[field === "name" && body.name.trim() ? "business" : field];
      (input.disabled ? preference : input).focus();
      return;
    }
    received = true;
    success.dataset.receipt = result.duplicate ? "duplicate" : "new";
    success.querySelector("h2").textContent = result.duplicate ? "A request is already recorded." : "Request received.";
    confirmation.textContent = result.duplicate
      ? "A request using these contact details has already been submitted. Email randy@bookedradar.com to confirm its status or change your contact preference."
      : body.contactPreference === "phone"
      ? "You asked for a phone call. We’ll follow up at the number you provided."
      : "You chose email only. We’ll follow up by email, with no sales call.";
    form.hidden = true;
    success.hidden = false;
    success.focus();
    if (created) recordNewRequest(attribution, result.adsDestination);
  } catch {
    // Never offer another write while receipt of this request is unknown.
    receiptUncertain = true;
    status.textContent = "We couldn’t confirm your request. Your request may have been received. Your details are still here. Online resubmission is paused. Please email randy@bookedradar.com for help; don’t submit repeatedly.";
    status.focus();
  } finally {
    sending = false;
    submit.disabled = receiptUncertain;
    submit.textContent = receiptUncertain ? "Contact us to confirm" : submitLabel;
  }
});

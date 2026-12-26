// Operator-reported state only. No provider or payment integration.
const outcomes = new Set([null, 'no_answer', 'reached', 'booked', 'paid', 'not_booked']);
export const validJobOutcome = value => outcomes.has(value);

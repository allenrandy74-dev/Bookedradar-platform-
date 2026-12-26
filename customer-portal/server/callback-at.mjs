// An internal team reminder. No delivery, calling, customer promises or time-zone guessing.
export function validCallbackAt(value) {
  return value === null || (typeof value === 'string'
    && /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
}

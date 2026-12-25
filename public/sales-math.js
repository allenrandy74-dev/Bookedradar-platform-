// Inputs describe a single month. Calculate at full precision before formatting.
export function estimateOpportunity(missed, rate, value) {
  const fields = [missed, rate, value];
  if (fields.some(n => typeof n !== 'number' || !Number.isFinite(n) || n < 0) ||
      !Number.isInteger(missed) || missed > 100000 || rate > 100 || value > 1000000) return null;
  const jobs = missed * rate / 100;
  return { jobs, gross: jobs * value };
}

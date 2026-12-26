// The team reports one current result per inquiry. This never changes booking or billing.
export const JOB_LABELS = Object.freeze({
  no_answer:'No answer',
  reached:'Reached customer',
  booked:'Job booked',
  paid:'Marked paid',
  not_booked:'No job booked'
});

export const validOutcome = value => value === null ||
  (typeof value === 'string' && Object.hasOwn(JOB_LABELS, value));

export function jobCounts(records) {
  let booked=0, paid=0, missing=0;
  for (const record of records) {
    if (record.jobOutcome==='booked') booked++;
    if (record.jobOutcome==='paid') paid++;
    if (record.status==='closed' && record.jobOutcome==null) missing++;
  }
  return {booked,paid,missing};
}

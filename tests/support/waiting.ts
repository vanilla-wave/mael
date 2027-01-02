/** Whether the records of waiting packets are exactly those the stored state lists: null, or what differs. */
export function waitingMismatch(records: Map<string, string>): string | null {
  const raw = records.get('state');
  const listed = raw ? (JSON.parse(raw).waiting as Array<{ device: string; seq: number }>).map((w) => `in:${w.device}.${w.seq}`).sort() : [];
  const held = [...records.keys()].filter((key) => key.startsWith('in:')).sort();
  return listed.join() === held.join() ? null : `waiting [${listed.join()}] but records [${held.join()}]`;
}

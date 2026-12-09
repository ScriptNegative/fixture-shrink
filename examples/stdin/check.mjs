import {readFileSync} from 'node:fs';

const batch = JSON.parse(readFileSync(0, 'utf8'));
if (batch.schemaVersion !== 1 || !Array.isArray(batch.events)) {
  console.log('VALIDATION: incompatible batch');
} else {
  const seen = new Set();
  for (const event of batch.events) {
    if (typeof event?.id !== 'string' || typeof event?.region !== 'string') continue;
    const key = JSON.stringify([event.region, event.id.trim().toLowerCase()]);
    if (seen.has(key)) {
      console.log('REPRO: duplicate-event');
      console.log(`REGION: ${event.region}`);
      break;
    }
    seen.add(key);
  }
}

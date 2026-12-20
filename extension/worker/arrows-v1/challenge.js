import { InputError } from './site-rules.js';

export const CHALLENGES_KEY = 'seatkeeperChallenges';
const MAX_PENDING = 16;
const DIRECTIONS = ['up', 'right', 'down', 'left'];
const SEQUENCE_LENGTH = 4;

export class ChallengeError extends InputError {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function staleChallenge(message = 'This challenge is no longer active. Start a new one.') {
  return new ChallengeError('challengeExpired', message);
}

function makeSequence() {
  const sequence = [];
  while (sequence.length < SEQUENCE_LENGTH) {
    const choices = DIRECTIONS.filter(direction => direction !== sequence.at(-1));
    sequence.push(choices[Math.floor(Math.random() * choices.length)]);
  }
  return sequence;
}

function hasArrowSequence(record) {
  const sequence = record?.sequence;
  if (!Array.isArray(sequence) || sequence.length !== SEQUENCE_LENGTH) return false;
  for (const [index, direction] of sequence.entries()) {
    if (!DIRECTIONS.includes(direction) || direction === sequence[index - 1]) return false;
  }
  return true;
}

async function pendingChallenges() {
  const saved = (await chrome.storage.local.get(CHALLENGES_KEY))[CHALLENGES_KEY];
  return Array.isArray(saved) ? saved.slice(-MAX_PENDING) : [];
}

export async function beginChallenge(action, site = null) {
  const pending = await pendingChallenges();
  const other = pending.filter(record => hasArrowSequence(record) && (record.action !== action || record.site !== site));
  const challenge = { id: crypto.randomUUID(), sequence: makeSequence() };
  await chrome.storage.local.set({
    [CHALLENGES_KEY]: [...other.slice(1 - MAX_PENDING), { ...challenge, action, site }]
  });
  return challenge;
}

export async function cancelChallenge(id) {
  if (typeof id !== 'string' || !id) return;
  const pending = await pendingChallenges();
  const remaining = pending.filter(record => record?.id !== id);
  if (remaining.length !== pending.length) {
    await chrome.storage.local.set({ [CHALLENGES_KEY]: remaining });
  }
}

// Return the remaining records without writing yet. The worker commits them
// together with the settings change, so a failed save leaves the puzzle usable.
export async function remainingChallengesAfterSolve(message, action, site = null) {
  if (typeof message.challengeId !== 'string' || !message.challengeId) throw staleChallenge();
  const pending = await pendingChallenges();
  const challenge = pending.find(record => record && record.id === message.challengeId
    && record.action === action && record.site === site);
  if (!hasArrowSequence(challenge)) throw staleChallenge();
  const submitted = message.sequence;
  if (!Array.isArray(submitted) || submitted.length !== SEQUENCE_LENGTH
    || !challenge.sequence.every((direction, index) => direction === submitted[index])) {
    throw new ChallengeError('wrongAnswer', 'The arrows were in a different order. Try again.');
  }
  return pending.filter(record => record && (record.action !== action || record.site !== site));
}

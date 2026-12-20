import { InputError } from './site-rules.js';

export const CHALLENGES_KEY = 'seatkeeperChallenges';
const MAX_PENDING = 16;
const VARIABLES = ['x', 'y', 'z'];
const ANSWER_LIMIT = 12;

export class ChallengeError extends InputError {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function staleChallenge(message = 'This challenge is no longer active. Start a new one.') {
  return new ChallengeError('challengeExpired', message);
}

function sampleThree(minimum, maximum) {
  const pool = Array.from({ length: maximum - minimum + 1 }, (_, i) => minimum + i);
  return Array.from({ length: 3 }, () => pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
}

function determinant([[a, b, c], [d, e, f], [g, h, i]]) {
  return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
}

function makeEquations() {
  let rows;
  do {
    rows = Array.from({ length: 3 }, () => sampleThree(2, 9));
  } while (Math.abs(determinant(rows)) < 20
    || [0, 1, 2].some(col => new Set(rows.map(row => row[col])).size < 3));

  let solution;
  do {
    solution = sampleThree(-ANSWER_LIMIT, ANSWER_LIMIT);
  } while (solution.every(value => Math.abs(value) < 4));
  return rows.map(([x, y, z]) => ({
    x, y, z, total: x * solution[0] + y * solution[1] + z * solution[2]
  }));
}

async function pendingChallenges() {
  const saved = (await chrome.storage.local.get(CHALLENGES_KEY))[CHALLENGES_KEY];
  return Array.isArray(saved) ? saved.slice(-MAX_PENDING) : [];
}

export async function beginChallenge(action, site = null) {
  const pending = await pendingChallenges();
  const other = pending.filter(record => record && (record.action !== action || record.site !== site));
  const challenge = { id: crypto.randomUUID(), equations: makeEquations() };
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

function parseAnswer(value) {
  if (typeof value !== 'string' || !/^[+-]?\d+$/.test(value.trim())) return NaN;
  const number = Number(value.trim());
  return Math.abs(number) <= ANSWER_LIMIT ? number : NaN;
}

// Return the remaining records without writing yet. The worker commits them
// together with the settings change, so a failed save leaves the puzzle usable.
export async function remainingChallengesAfterSolve(message, action, site = null) {
  if (typeof message.challengeId !== 'string' || !message.challengeId) throw staleChallenge();
  const pending = await pendingChallenges();
  const challenge = pending.find(record => record && record.id === message.challengeId
    && record.action === action && record.site === site);
  if (!challenge || !Array.isArray(challenge.equations) || challenge.equations.length !== 3) {
    throw staleChallenge();
  }
  const [x, y, z] = VARIABLES.map(variable => parseAnswer(message.answers?.[variable]));
  if (!challenge.equations.every(row => row && row.x * x + row.y * y + row.z * z === row.total)) {
    throw new ChallengeError('wrongAnswer', 'Those values don’t solve all three equations. Try again.');
  }
  return pending.filter(record => record && (record.action !== action || record.site !== site));
}

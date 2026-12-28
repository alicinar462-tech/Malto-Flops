export function checkSpendingLimit({ requested = 0, spent = 0, reviewLimit = 0, dailyLimit = 0 } = {}) {
  for (const [name, value] of Object.entries({ requested, spent, reviewLimit, dailyLimit })) {
    if (!Number.isFinite(value) || value < 0) throw new TypeError(`${name} must be a non-negative number.`);
  }
  return Object.freeze({ allowed: requested <= reviewLimit && spent + requested <= dailyLimit, requested, reviewLimit, dailyRemaining: Math.max(0, dailyLimit - spent) });
}

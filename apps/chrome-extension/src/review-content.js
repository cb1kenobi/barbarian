export function pullRequestSummary(review) {
  return review?.simple_summary?.trim()
    || 'Barbarian does not have a summary for this pull request yet.';
}

export function reviewRoundCount(review) {
  const count = Number(review?.review_round_count);
  return Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
}

export function reviewFailureMessage(review) {
  // The queue can retain the previous error while the next attempt is running.
  if (review.status !== 'agent_failed') return null;
  return review.last_agent_error?.trim() || 'The agent failed without recording an error message.';
}

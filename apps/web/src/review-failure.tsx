import { reviewFailureMessage } from '../../chrome-extension/src/review-content.js';

export function ReviewFailure({ review, onDetails }: {
  review: { status: string; last_agent_error: string | null };
  onDetails?: () => void;
}) {
  const message = reviewFailureMessage(review);
  if (!message) return null;
  if (!onDetails) return <div className="review-failure-preview">{message}</div>;
  return <section className="review-failure" role="status">
    <header>
      <strong>Agent review failed</strong>
      <button type="button" aria-haspopup="dialog" onClick={onDetails}>View details</button>
    </header>
    <pre>{message}</pre>
  </section>;
}

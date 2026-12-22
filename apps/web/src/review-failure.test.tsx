import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ReviewFailure } from './review-failure';

describe('review failure', () => {
  const review = { status: 'agent_failed', last_agent_error: 'Failed to post <comment>\nPermission denied' };

  it('shows the saved error on cards and offers run details in the drawer', () => {
    const card = renderToStaticMarkup(<ReviewFailure review={review} />);
    expect(card).toContain('Failed to post &lt;comment&gt;');
    const drawer = renderToStaticMarkup(<ReviewFailure review={review} onDetails={() => {}} />);
    expect(drawer).toContain('<pre>Failed to post &lt;comment&gt;\nPermission denied</pre>');
    expect(drawer).toContain('View details');
  });

  it('explains missing errors and hides stale errors after a retry', () => {
    const missing = renderToStaticMarkup(<ReviewFailure review={{ ...review, last_agent_error: ' ' }} />);
    expect(missing).toContain('without recording an error message');
    for (const status of ['agent_working', 'ready_to_merge']) {
      expect(renderToStaticMarkup(<ReviewFailure review={{ ...review, status }} />)).toBe('');
    }
  });
});

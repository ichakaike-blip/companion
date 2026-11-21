/* Companion Coding — approval card and remembered-grant UI helpers.
 * Plain script (no modules) so it loads under the strict CSP; app.js uses window.CodingApprovalUI.
 * DOM creation goes through the `el` function passed in, which keeps this file testable without a browser. */
(function (root) {
  'use strict';

  /** Buttons for a pending approval. "Always approve" appears only when the server says the scope can be remembered. */
  function approvalActions(approval) {
    const scope = (approval && approval.scope) || {};
    const out = [{ decision: 'approve', label: 'Approve once', primary: true }];
    if (scope.rememberable) out.push({ decision: 'always', label: 'Always approve for this session', primary: false });
    out.push({ decision: 'deny', label: 'Deny', primary: false, deny: true });
    return out;
  }

  /** The sentence under the detail explaining exactly what "Always approve" covers, or why it isn't offered. */
  function scopeNote(approval) {
    const scope = (approval && approval.scope) || {};
    if (scope.rememberable && scope.label) {
      return `Always approve covers only: ${scope.label}, in this session. Anything else still asks. The server remembers this; the agent is still answered "allow once" each time. Revoke it under Remembered approvals.`;
    }
    return `Approve once only: ${scope.reason || 'this action cannot be remembered'}.`;
  }

  function outcomeText(approval) {
    const status = (approval && approval.status) || 'pending';
    const decision = approval && approval.decision;
    if (status === 'approved' && decision === 'grant') return 'Approved automatically by your remembered approval for this session.';
    if (status === 'approved' && decision === 'always') return `Approved and remembered for this session: ${(approval.scope && approval.scope.label) || ''}`;
    if (status === 'approved') return 'Approved once.';
    if (status === 'denied') return 'Denied.';
    if (status === 'expired') return 'Expired before a decision.';
    return null;
  }

  /**
   * One in-flight request per id. `post(path, body)` performs the request. A second call for the same id
   * while the first is pending is ignored (no double submit). Returns { busy(id), decide(), revoke() }.
   */
  function createActions(post) {
    const inflight = new Set();
    const run = async (key, path, body) => {
      if (!key || inflight.has(key)) return { skipped: true };
      inflight.add(key);
      try {
        await post(path, body);
        return { ok: true };
      } finally {
        inflight.delete(key);
      }
    };
    return {
      busy: (id) => inflight.has(`a:${id}`) || inflight.has(`g:${id}`),
      decide: (approvalId, decision, sessionId) => {
        if (decision !== 'approve' && decision !== 'always' && decision !== 'deny') throw new Error('bad decision');
        const body = sessionId ? { decision, session_id: sessionId } : { decision };
        return run(`a:${approvalId}`, `/api/approvals/${encodeURIComponent(approvalId)}`, body);
      },
      revoke: (grantId, sessionId) => run(`g:${grantId}`, `/api/grants/${encodeURIComponent(grantId)}/revoke`, sessionId ? { session_id: sessionId } : {}),
    };
  }

  function buildApprovalCard(el, approval, opts) {
    const status = approval.status || 'pending';
    const risk = String(approval.risk || 'medium').toLowerCase();
    const busy = Boolean(opts && opts.busy);
    const card = el('article', { className: 'approval-card', dataset: { status, approvalId: approval.id }, 'aria-label': `Approval: ${approval.title || approval.kind}` });
    card.appendChild(
      el('div', { className: 'approval-top' }, [
        el('h3', { className: 'approval-title', text: approval.title || 'Action approval required' }),
        el('div', { className: 'approval-badges' }, [
          approval.kind ? el('span', { className: 'badge', text: approval.kind }) : null,
          el('span', { className: `badge badge-${risk}`, text: `${risk} risk` }),
          el('span', { className: `badge badge-${status}`, text: approval.decision === 'grant' ? 'remembered' : status }),
        ]),
      ]),
    );
    if (approval.detail) card.appendChild(el('pre', { className: 'approval-detail', text: String(approval.detail) }));
    if (status === 'pending') {
      card.appendChild(el('p', { className: 'approval-scope', text: scopeNote(approval) }));
      card.appendChild(
        el(
          'div',
          { className: 'approval-actions' },
          approvalActions(approval).map((a) =>
            el('button', {
              type: 'button',
              className: a.primary ? 'pill-btn pill-btn-primary' : a.deny ? 'pill-btn btn-deny' : 'pill-btn pill-btn-secondary',
              disabled: busy,
              dataset: { decision: a.decision },
              text: busy && a.primary ? 'Submitting…' : a.label,
              onClick: () => opts && opts.onDecide && opts.onDecide(a.decision),
            }),
          ),
        ),
      );
    } else {
      const t = outcomeText(approval);
      if (t) card.appendChild(el('p', { className: 'approval-scope', text: t }));
    }
    return card;
  }

  /** "Remembered approvals" list for the session, each with Revoke. */
  function buildGrantsSection(el, grants, opts) {
    const list = Array.isArray(grants) ? grants : [];
    const busy = (opts && opts.busy) || (() => false);
    return el('section', { className: 'grants-section', 'aria-label': 'Remembered approvals for this session' }, [
      el('h3', { className: 'grants-title', text: 'Remembered approvals (this session)' }),
      el('p', {
        className: 'grants-note',
        text: list.length
          ? 'These exact actions run without asking again in this session only. Revoking takes effect for the next matching action.'
          : 'None. Use "Always approve for this session" on an approval card to remember one exact command or file. Allow edits mode is separate and never covers commands.',
      }),
      list.length
        ? el(
            'ul',
            { className: 'grants-list' },
            list.map((g) =>
              el('li', { className: 'grant-row', dataset: { grantId: g.id } }, [
                el('span', { className: 'grant-label', text: g.label }),
                el('span', { className: 'grant-meta', text: `used ${g.uses || 0}×` }),
                el('button', {
                  type: 'button',
                  className: 'chip-btn',
                  disabled: busy(g.id),
                  'aria-label': `Revoke: ${g.label}`,
                  text: busy(g.id) ? 'Revoking…' : 'Revoke',
                  onClick: () => opts && opts.onRevoke && opts.onRevoke(g.id),
                }),
              ]),
            ),
          )
        : null,
    ]);
  }

  root.CodingApprovalUI = { approvalActions, scopeNote, outcomeText, createActions, buildApprovalCard, buildGrantsSection };
})(typeof window !== 'undefined' ? window : globalThis);

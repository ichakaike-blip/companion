(() => {
  'use strict';

  /* =========================================================================
   * Companion Coding Web UI — Vanilla JS (Zero dependencies, zero storage)
   * Follows ~/coding-api-contract.txt strictly.
   * ========================================================================= */

  const THOUGHT_TYPES = new Set(['thought', 'thinking', 'reasoning', 'internal_thought', 'chain_of_thought']);
  const ACTIVE_JOB_STATUSES = new Set(['queued', 'running']);

  const state = {
    csrf: '',
    user: null,
    projects: [],
    agents: [],
    sessions: [],
    activeSessionId: null,
    activeSession: null,
    jobs: [],
    events: [],
    seenSeqs: new Set(),
    lastSeq: 0,
    approvals: [],
    grants: [],
    diff: null,
    diffLoading: false,
    diffError: null,
    terminal: { output: '', available: true, reason: '' },
    terminalLoading: false,
    terminalError: null,
    terminalEventSeqs: new Set(),
    results: null,
    resultsLoading: false,
    resultsError: null,
    activeTab: 'chat',
    connState: 'connecting', // connecting | connected | reconnecting | disconnected | error
    bootstrapped: false,
    bootstrapError: null,
    banner: null,
    eventSource: null,
    reconnectTimer: null,
    reconnectAttempts: 0,
    submittingPrompt: false,
    cancellingJobId: null,
    resolvingApprovals: new Set(),
    requestingTerminalCmd: false,
    drawerOpen: false,
    pendingFiles: [],
    usage: null,
    gpt: null,
    usageLoading: false,
    form: {
      project: '',
      agent: '',
      model: '',
      mode: 'ask',
    },
  };

  /* -------------------------------------------------------------------------
   * DOM references
   * ------------------------------------------------------------------------- */
  const $ = (id) => document.getElementById(id);
  const MODES = [
    { id: 'ask', label: 'Ask', long: 'Ask (edits and commands ask)' },
    { id: 'edits', label: 'Allow edits', long: 'Allow edits (project file edits run without asking; commands still ask)' },
    { id: 'auto', label: 'Approve for me', long: 'Approve for me (everything runs without asking, including risky actions)' },
  ];
  const modeInfo = (m) => MODES.find((x) => x.id === m) || MODES[0];

  const dom = {
    app: $('app'),
    scrim: $('drawer-scrim'),
    sidebar: $('sidebar'),
    btnOpenSidebar: $('btn-open-sidebar'),
    btnCloseSidebar: $('btn-close-sidebar'),
    sidebarPendingDot: $('sidebar-pending-dot'),
    btnNewSession: $('btn-new-session'),
    btnNewSessionTop: $('btn-new-session-top'),
    btnRefreshSessions: $('btn-refresh-sessions'),
    sessionsList: $('sessions-list'),
    ownerBadge: $('owner-badge'),
    btnOpenResultsSidebar: $('btn-open-results-sidebar'),

    activeSessionTitle: $('active-session-title'),
    activeSessionMeta: $('active-session-meta'),
    btnConnPill: $('btn-connection-pill'),
    connLabel: $('conn-label'),

    globalBanner: $('global-banner'),
    globalBannerText: $('global-banner-text'),
    btnBannerRetry: $('btn-banner-retry'),
    btnBannerDismiss: $('btn-banner-dismiss'),

    approvalStrip: $('approval-strip'),
    approvalStripText: $('approval-strip-text'),
    btnJumpApprovals: $('btn-jump-approvals'),

    tabButtons: Array.from(document.querySelectorAll('.tab-pill[data-tab]')),
    tabApprovalsBadge: $('tab-approvals-badge'),
    tabDiffBadge: $('tab-diff-badge'),

    jobBar: $('job-bar'),
    jobSpinner: $('job-spinner'),
    jobStatusText: $('job-status-text'),
    btnCancelJob: $('btn-cancel-job'),

    panelChat: $('panel-chat'),
    chatScroll: $('chat-scroll'),
    chatTimeline: $('chat-timeline'),
    btnScrollBottom: $('btn-scroll-bottom'),
    composerWrap: $('composer-wrap'),
    composerMetaRow: $('composer-meta-row'),
    btnComposerOptions: $('btn-composer-options'),
    chkNeedsEmulator: $('chk-needs-emulator'),
    btnAttach: $('btn-attach'),
    newProject: $('new-project'),
    newProjectName: $('new-project-name'),
    btnCreateProject: $('btn-create-project'),
    chkProjectGithub: $('chk-project-github'),
    newProjectError: $('new-project-error'),
    fileInput: $('file-input'),
    composerFiles: $('composer-files'),
    usageList: $('usage-list'),
    btnRefreshUsage: $('btn-refresh-usage'),
    composerHint: $('composer-hint'),
    promptForm: $('prompt-form'),
    promptInput: $('prompt-input'),
    btnSendPrompt: $('btn-send-prompt'),

    panelApprovals: $('panel-approvals'),
    approvalsContainer: $('approvals-container'),
    btnRefreshApprovals: $('btn-refresh-approvals'),

    panelDiff: $('panel-diff'),
    diffBranchMeta: $('diff-branch-meta'),
    diffContainer: $('diff-container'),
    btnRefreshDiff: $('btn-refresh-diff'),

    panelTerminal: $('panel-terminal'),
    terminalStatusMeta: $('terminal-status-meta'),
    terminalPendingBox: $('terminal-pending-box'),
    terminalOutput: $('terminal-output'),
    terminalForm: $('terminal-form'),
    terminalCmdInput: $('terminal-cmd-input'),
    btnSendCmd: $('btn-send-cmd'),
    btnCopyTerminal: $('btn-copy-terminal'),
    btnRefreshTerminal: $('btn-refresh-terminal'),

    panelResults: $('panel-results'),
    resultsContainer: $('results-container'),
    btnRefreshResults: $('btn-refresh-results'),

    modalNewSession: $('modal-new-session'),
    btnCloseNewSession: $('btn-close-new-session'),
    newSessionForm: $('new-session-form'),
    projectPickerList: $('project-picker-list'),
    selectProject: $('select-project'),
    agentPickerPills: $('agent-picker-pills'),
    agentPickerNote: $('agent-picker-note'),
    selectModel: $('select-model'),
    modePickerPills: $('mode-picker-pills'),
    inputSessionTitle: $('input-session-title'),
    chkWorktree: $('chk-worktree'),
    newSessionError: $('new-session-error'),
    btnCreateSessionSubmit: $('btn-create-session-submit'),

    modalArtifact: $('modal-artifact'),
    modalArtifactTitle: $('modal-artifact-title'),
    modalArtifactMime: $('modal-artifact-mime'),
    btnArtifactOpen: $('btn-artifact-open'),
    btnCloseArtifact: $('btn-close-artifact'),
    modalArtifactBody: $('modal-artifact-body'),

    toastRegion: $('toast-region'),
  };

  /* -------------------------------------------------------------------------
   * Pure DOM Helpers (safe node construction only)
   * ------------------------------------------------------------------------- */
  const el = window.replyElement;
  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function isSafeHref(url) {
    if (typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (trimmed.startsWith('/')) return !trimmed.startsWith('//');
    try {
      const parsed = new URL(trimmed, window.location.origin);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      return false;
    }
  }

  function isSafeArtifactUrl(url) {
    if (typeof url !== 'string') return false;
    const trimmed = url.trim();
    return trimmed.startsWith('/api/') && !trimmed.startsWith('//');
  }

  let toastTimer = null;
  function showToast(message) {
    clear(dom.toastRegion);
    if (toastTimer) window.clearTimeout(toastTimer);
    const t = el('div', { className: 'toast', text: message });
    dom.toastRegion.appendChild(t);
    toastTimer = window.setTimeout(() => {
      clear(dom.toastRegion);
      toastTimer = null;
    }, 2400);
  }

  async function copyText(text, label) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        showToast(label || 'Copied');
        return;
      }
    } catch {
      // Fallback below
    }
    const ta = el('textarea', {
      className: 'sr-only',
      'aria-hidden': 'true',
    });
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast(label || 'Copied');
    } catch {
      showToast('Copy unavailable');
    } finally {
      document.body.removeChild(ta);
    }
  }

  function formatRelativeTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const diffMs = Date.now() - d.getTime();
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function formatShortTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }

  const renderMarkdown = window.makeReplyRenderer(el, copyText);

  /* -------------------------------------------------------------------------
   * API Client (Same-origin cookie + in-memory CSRF token)
   * ------------------------------------------------------------------------- */
  class ApiError extends Error {
    constructor(message, status, payload) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.payload = payload;
    }
  }

  async function apiFetch(path, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const isMutating = method !== 'GET' && method !== 'HEAD';
    const headers = new Headers(options.headers || {});
    headers.set('Accept', 'application/json');

    let body = options.body;
    if (isMutating) {
      if (state.csrf) headers.set('X-CSRF-Token', state.csrf);
      if (body !== undefined && typeof body !== 'string') {
        headers.set('Content-Type', 'application/json');
        body = JSON.stringify(body);
      }
    }

    let res;
    try {
      res = await fetch(path, {
        method,
        credentials: 'same-origin',
        headers,
        body,
      });
    } catch {
      throw new ApiError('Network unreachable. Check your Tailscale connection and reconnect.', 0, null);
    }

    const contentType = res.headers.get('content-type') || '';
    let payload = null;
    if (contentType.includes('application/json')) {
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }
    } else {
      const txt = await res.text().catch(() => '');
      payload = txt ? { error: txt.slice(0, 240) } : null;
    }

    if (!res.ok) {
      const msg =
        (payload && typeof payload.error === 'string' && payload.error.trim()) ||
        (res.status === 401
          ? 'Owner authentication required via Tailscale Serve.'
          : res.status === 403
          ? 'Session or CSRF check failed. Reconnect to refresh.'
          : `Request failed (HTTP ${res.status}).`);

      // One-shot automatic CSRF refresh if server rejected stale token (non-prompt or safe retry)
      if (res.status === 403 && isMutating && !options._retriedCsrf && /csrf/i.test(msg)) {
        try {
          const fresh = await apiFetch('/api/bootstrap', { method: 'GET' });
          if (fresh && typeof fresh.csrf === 'string') {
            state.csrf = fresh.csrf;
            return apiFetch(path, { ...options, _retriedCsrf: true });
          }
        } catch {
          // fall through to throw original error
        }
      }
      throw new ApiError(msg, res.status, payload);
    }

    return payload;
  }

  /* -------------------------------------------------------------------------
   * Default Agent / Model Resolution (Kiro + claude-opus-5.5 default)
   * ------------------------------------------------------------------------- */
  function pickDefaultAgent(agents) {
    if (!Array.isArray(agents) || !agents.length) return null;
    const kiroAvail = agents.find((a) => a.id === 'kiro' && a.available);
    if (kiroAvail) return kiroAvail;
    const anyAvail = agents.find((a) => a.available);
    if (anyAvail) return anyAvail;
    const kiro = agents.find((a) => a.id === 'kiro');
    return kiro || agents[0];
  }

  function pickDefaultModel(agent) {
    if (!agent) return '';
    const models = Array.isArray(agent.models) ? agent.models : [];
    if (agent.id === 'kiro') {
      const exactOpus55 = models.find((m) => m.id === 'claude-opus-5.5');
      if (exactOpus55) return exactOpus55.id;
      const fuzzyOpus55 = models.find((m) => /opus/i.test(`${m.id} ${m.name}`) && /5\.5/.test(`${m.id} ${m.name}`));
      if (fuzzyOpus55) return fuzzyOpus55.id;
    }
    if (agent.defaultModel && models.some((m) => m.id === agent.defaultModel)) {
      return agent.defaultModel;
    }
    if (agent.defaultModel && !models.length) return agent.defaultModel;
    return models[0] ? models[0].id : '';
  }

  function pickDefaultProject(projects) {
    if (!Array.isArray(projects) || !projects.length) return null;
    const companion = projects.find((p) => p.id === 'companion' && !p.external);
    if (companion) return companion;
    const usable = projects.find((p) => !p.external);
    return usable || projects[0];
  }

  function initFormDefaults() {
    const proj = pickDefaultProject(state.projects);
    if (!state.form.project || !state.projects.some((p) => p.id === state.form.project && !p.external)) {
      state.form.project = proj && !proj.external ? proj.id : '';
    }
    const agent =
      state.agents.find((a) => a.id === state.form.agent && a.available) || pickDefaultAgent(state.agents);
    state.form.agent = agent ? agent.id : '';
    if (agent) {
      const validExisting = (agent.models || []).some((m) => m.id === state.form.model);
      state.form.model = validExisting ? state.form.model : pickDefaultModel(agent);
    } else {
      state.form.model = '';
    }
  }

  /* -------------------------------------------------------------------------
   * Connection Status & Banner Helpers
   * ------------------------------------------------------------------------- */
  function setConnState(conn) {
    state.connState = conn;
    dom.btnConnPill.dataset.conn = conn;
    const labels = {
      connecting: 'Connecting',
      connected: 'Live',
      reconnecting: 'Reconnecting…',
      disconnected: 'Disconnected',
      error: 'Error',
    };
    dom.connLabel.textContent = labels[conn] || conn;
  }

  function showBanner(text, { tone = 'error', actionLabel = 'Reconnect', onAction = null } = {}) {
    state.banner = { text, tone, actionLabel, onAction };
    dom.globalBanner.hidden = false;
    dom.globalBanner.dataset.tone = tone;
    dom.globalBannerText.textContent = text;
    if (actionLabel) {
      dom.btnBannerRetry.hidden = false;
      dom.btnBannerRetry.textContent = actionLabel;
    } else {
      dom.btnBannerRetry.hidden = true;
    }
  }

  function hideBanner() {
    state.banner = null;
    dom.globalBanner.hidden = true;
  }

  /* -------------------------------------------------------------------------
   * Event Normalization & Merging (Strict seq dedupe, no raw thoughts)
   * ------------------------------------------------------------------------- */
  function parseEventData(raw) {
    if (raw === null || raw === undefined) return {};
    if (typeof raw === 'object') return raw;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try {
          return JSON.parse(trimmed);
        } catch {
          return { text: raw };
        }
      }
      return { text: raw };
    }
    return { text: String(raw) };
  }

  function normalizeEvent(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const seq = Number(raw.seq);
    return {
      seq: Number.isFinite(seq) ? seq : 0,
      type: String(raw.type || 'unknown'),
      data: parseEventData(raw.data),
      ts: raw.ts || new Date().toISOString(),
      job_id: raw.job_id || null,
    };
  }

  function upsertApproval(approval) {
    if (!approval || !approval.id) return;
    const idx = state.approvals.findIndex((a) => a.id === approval.id);
    if (idx >= 0) {
      state.approvals[idx] = { ...state.approvals[idx], ...approval };
    } else {
      state.approvals.unshift(approval);
    }
  }

  function upsertSessionInList(session) {
    if (!session || !session.id) return;
    const idx = state.sessions.findIndex((s) => s.id === session.id);
    if (idx >= 0) {
      state.sessions[idx] = { ...state.sessions[idx], ...session };
    } else {
      state.sessions.unshift(session);
    }
    state.sessions.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  }

  function applyEventSideEffects(ev) {
    const d = ev.data || {};
    if (ev.type === 'approval' && d.approval && d.approval.id) {
      upsertApproval(d.approval);
    } else if (ev.type === 'grants' && Array.isArray(d.grants)) {
      state.grants = d.grants;
    } else if (ev.type === 'mode' && d.session_id && MODES.some((m) => m.id === d.mode)) {
      const target = state.sessions.find((x) => x.id === d.session_id);
      if (target) target.mode = d.mode;
      if (state.activeSession && state.activeSession.id === d.session_id) state.activeSession.mode = d.mode;
    } else if (ev.type === 'status') {
      const status = String(d.status || '');
      const jobId = d.jobId || d.job_id || ev.job_id;
      if (jobId) {
        const job = state.jobs.find((j) => j.id === jobId);
        if (job) {
          job.status = status;
          if (d.error) job.error = d.error;
        } else if (status) {
          state.jobs.push({
            id: jobId,
            session_id: state.activeSessionId,
            prompt: '',
            status,
            error: d.error || null,
          });
        }
      }
      if (state.activeSession && status) {
        state.activeSession.status = status;
        upsertSessionInList(state.activeSession);
      }
      if (status === 'completed' || status === 'failed' || status === 'cancelled') {
        state.cancellingJobId = null;
        if (state.activeTab === 'diff') loadDiff(false);
      }
    } else if (ev.type === 'terminal') {
      const chunk = typeof d === 'string' ? d : d.text ?? '';
      if (chunk && !state.terminalEventSeqs.has(ev.seq)) {
        state.terminalEventSeqs.add(ev.seq);
        state.terminal.output = (state.terminal.output || '') + chunk;
      }
    } else if (ev.type === 'result') {
      state.results = null; // mark stale so Results tab reloads fresh data
    }
  }

  function ingestEvent(raw, { isLive = false } = {}) {
    const ev = normalizeEvent(raw);
    if (!ev) return false;
    if (ev.seq > 0) {
      if (state.seenSeqs.has(ev.seq)) return false;
      state.seenSeqs.add(ev.seq);
      if (ev.seq > state.lastSeq) state.lastSeq = ev.seq;
    }
    state.events.push(ev);
    applyEventSideEffects(ev);
    if (isLive) {
      state.events.sort((a, b) => a.seq - b.seq);
    }
    return true;
  }

  function getActiveJob() {
    for (let i = state.jobs.length - 1; i >= 0; i -= 1) {
      if (ACTIVE_JOB_STATUSES.has(state.jobs[i].status)) return state.jobs[i];
    }
    return null;
  }

  function getPendingApprovals() {
    return state.approvals.filter((a) => a.status === 'pending');
  }

  /* -------------------------------------------------------------------------
   * Bootstrap & Data Loaders
   * ------------------------------------------------------------------------- */
  async function bootstrap() {
    setConnState('connecting');
    state.bootstrapError = null;
    dom.app.dataset.state = 'loading';
    renderAll();

    try {
      const data = await apiFetch('/api/bootstrap', { method: 'GET' });
      state.csrf = typeof data.csrf === 'string' ? data.csrf : '';
      state.user = data.user || null;
      state.projects = Array.isArray(data.projects) ? data.projects : [];
      state.agents = Array.isArray(data.agents) ? data.agents : [];
      state.sessions = Array.isArray(data.sessions) ? data.sessions : [];
      state.sessions.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
      state.bootstrapped = true;
      dom.app.dataset.state = 'ready';
      initFormDefaults();
      void loadUsage(false);
      // The last mode you picked (new session or session switch) is the default for the next session.
      if (data.prefs && MODES.some((m) => m.id === data.prefs.mode)) state.form.mode = data.prefs.mode;
      hideBanner();

      // Select previously active or most recent session
      const targetId =
        (state.activeSessionId && state.sessions.some((s) => s.id === state.activeSessionId) && state.activeSessionId) ||
        (state.sessions[0] && state.sessions[0].id) ||
        null;

      if (targetId) {
        await openSession(targetId);
      } else {
        setConnState('connected');
        renderAll();
      }
    } catch (err) {
      state.bootstrapError = err instanceof Error ? err.message : 'Unable to reach Companion Coding backend.';
      dom.app.dataset.state = 'error';
      setConnState('error');
      showBanner(state.bootstrapError, {
        tone: 'error',
        actionLabel: 'Retry',
        onAction: () => bootstrap(),
      });
      renderAll();
    }
  }

  async function refreshSessionsList() {
    try {
      const data = await apiFetch('/api/sessions', { method: 'GET' });
      if (Array.isArray(data.sessions)) {
        state.sessions = data.sessions.slice().sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
        renderSessionsList();
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not refresh sessions');
    }
  }

  async function refreshProjectsAndAgents() {
    try {
      const [projRes, agentRes] = await Promise.all([
        apiFetch('/api/projects', { method: 'GET' }),
        apiFetch('/api/agents', { method: 'GET' }),
      ]);
      if (Array.isArray(projRes.projects)) state.projects = projRes.projects;
      if (Array.isArray(agentRes.agents)) state.agents = agentRes.agents;
      initFormDefaults();
    } catch {
      // Keep bootstrap data if refresh fails
    }
  }

  function closeStream() {
    if (state.reconnectTimer) {
      window.clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    if (state.eventSource) {
      try {
        state.eventSource.close();
      } catch {
        // ignore
      }
      state.eventSource = null;
    }
  }

  const drafts=new Map();
  const mic = $('voice-mic');
  const review = $('voice-review');
  const status = $('voice-status');
  const preview = $('voice-preview');
  const stopVoice = $('voice-stop');
  let recording;
  function release(r) {
    clearTimeout(r.timer);
    r.stream?.getTracks().forEach(track => track.stop());
    if (r.context && r.context.state !== 'closed') void r.context.close();
  }
  function cancelVoice() {
    const r = recording;
    recording = null;
    review.close();
    if (!r) return;
    release(r);
    if (r.id && !r.result) r.call('cancel').catch(() => {});
  }
  function failVoice(r, error) {
    if (recording !== r) return;
    cancelVoice();
    showToast(error.message || 'Could not record audio.');
  }
  review.oncancel = cancelVoice;
  $('voice-cancel').onclick = cancelVoice;
  window.addEventListener('pagehide', cancelVoice);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && recording && !recording.result) cancelVoice();
  });
  function insertVoice(r) {
    const input = dom.promptInput;
    const prior = input.value;
    const prefix = prior ? prior + '\n' : '';
    if (r.session === state.activeSessionId && r.result.transcript.trim()) {
      input.value = prefix + r.result.transcript.trim();
      input.dispatchEvent(new Event('input'));
    }
    cancelVoice();
    input.focus();
  }
  mic.onclick = async () => {
    if (recording || !state.activeSessionId) return;
    if (!navigator.mediaDevices?.getUserMedia) return showToast('Use HTTPS to enable microphone access.');
    const r = recording = {session:state.activeSessionId, sequence:0, pending:Promise.resolve()};
    r.call = (action, extra = {}) => apiFetch('/api/sessions/' + r.session + '/voice',
      {method:'POST', body:{action, id:r.id, ...extra}});
    status.textContent = 'Allow microphone access to dictate';
    r.timer = setTimeout(() => failVoice(r, Error('Microphone or connection timed out. Try again.')), 20000);
    preview.value = '';
    preview.readOnly = true;
    stopVoice.hidden = true;
    review.showModal();
    try {
      r.context = new AudioContext({sampleRate:16000});
      await r.context.resume();
      if (recording !== r) return;
      r.stream = await navigator.mediaDevices.getUserMedia({audio:true});
      if (recording !== r) return release(r);
      await r.context.audioWorklet.addModule('/voice-worklet.js');
      if (recording !== r) return;
      clearTimeout(r.timer);
      r.pending = r.call('start').then(({id}) => {
        r.id = id;
        if (recording !== r) return r.call('cancel');
      }).catch(error => failVoice(r,error));
      const node = new AudioWorkletNode(r.context, 'voice-pcm');
      node.port.onmessage = ({data}) => {
        if (recording !== r) return;
        if (!data) release(r);
        else r.lastAudio = Date.now();
        r.pending = r.pending.then(async () => {
          if (recording !== r) return;
          if (data) {
            const audio = btoa(String.fromCharCode(...new Uint8Array(data.buffer)));
            const part = await r.call('audio', {sequence:r.sequence++, audio});
            if (recording === r && part.text && preview.value !== part.text) {
              preview.value = part.text;
            }
          } else {
            r.result = await r.call('finish');
            if (recording !== r) return;
            insertVoice(r);
          }
          preview.scrollTop = preview.scrollHeight;
        }).catch(error => failVoice(r, error));
      };
      r.context.createMediaStreamSource(r.stream).connect(node).connect(r.context.destination);
      status.textContent = 'Listening…';
      stopVoice.hidden = false;
      stopVoice.onclick = () => {
        clearTimeout(r.timer);
        stopVoice.hidden = true;
        status.textContent = 'Transcribing…';
        node.port.postMessage('flush');
      };
      const start = r.lastAudio = Date.now();
      r.timer = setInterval(() => {
        const now = Date.now();
        if (now - r.lastAudio > 6000) return failVoice(r, Error('No microphone audio. Check access and retry.'));
        if (!r.id && now - start > 10000) return failVoice(r, Error('Voice connection timed out.'));
        if (now - start >= 1795000) stopVoice.click();
      }, 500);
    } catch (error) { failVoice(r, error); }
  };
  document.addEventListener('keydown', event => {
    if (event.altKey && event.code === 'KeyM' && !event.repeat) {
      event.preventDefault();
      if (!recording) mic.click();
      else if (!stopVoice.hidden) stopVoice.click();
    }
  });

  async function openSession(sessionId, { keepTab = false } = {}) {
    if(state.activeSessionId!==sessionId){
      if (recording) cancelVoice();
      if(state.submittingPrompt){showToast('Finishing your send. Please try again in a moment.');return;}
      if(state.activeSessionId)drafts.set(state.activeSessionId,{text:dom.promptInput.value,files:state.pendingFiles,emulator:dom.chkNeedsEmulator.checked});
      const draft=drafts.get(sessionId);
      dom.promptInput.value=draft?.text??'';
      state.pendingFiles=draft?.files??[];
      dom.chkNeedsEmulator.checked=!!draft?.emulator;
      renderPendingFiles();
      autoResizeTextarea();
      document.querySelector('.session-meter').open=false;
    }
    closeStream();
    state.activeSessionId = sessionId;
    void loadUsage(false);
    state.activeSession = state.sessions.find((s) => s.id === sessionId) || null;
    state.jobs = [];
    state.events = [];
    state.seenSeqs = new Set();
    state.lastSeq = 0;
    state.approvals = [];
    state.grants = [];
    state.diff = null;
    state.diffError = null;
    state.terminal = { output: '', available: true, reason: '' };
    state.terminalError = null;
    state.terminalEventSeqs = new Set();
    state.cancellingJobId = null;
    if (!keepTab) setActiveTab('chat');

    closeDrawer();
    renderAll();

    await loadSessionDetail(sessionId, { resetEvents: true });
    if (state.activeSessionId !== sessionId) return;

    connectStream(sessionId);

    if (state.activeTab === 'diff') loadDiff(false);
    if (state.activeTab === 'terminal') loadTerminal(false);
    if (state.activeTab === 'approvals') loadApprovals();
  }

  async function loadSessionDetail(sessionId, { resetEvents = false } = {}) {
    try {
      const detail = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'GET' });
      if (state.activeSessionId !== sessionId) return false;

      if (detail.session) {
        state.activeSession = detail.session;
        upsertSessionInList(detail.session);
      }
      state.jobs = Array.isArray(detail.jobs) ? detail.jobs : [];
      state.approvals = Array.isArray(detail.approvals) ? detail.approvals : [];
      state.grants = Array.isArray(detail.grants) ? detail.grants : [];

      if (resetEvents) {
        state.events = [];
        state.seenSeqs = new Set();
        state.lastSeq = 0;
      }

      const incoming = Array.isArray(detail.events) ? detail.events : [];
      for (const ev of incoming) {
        ingestEvent(ev, { isLive: false });
      }
      state.events.sort((a, b) => a.seq - b.seq);

      hideBanner();
      renderAll();
      scrollChatToBottom(true);
      return true;
    } catch (err) {
      if (state.activeSessionId !== sessionId) return false;
      const msg = err instanceof Error ? err.message : 'Failed to load session details.';
      setConnState('disconnected');
      showBanner(msg, {
        tone: 'error',
        actionLabel: 'Reconnect',
        onAction: () => reconcileAndReconnect(),
      });
      renderAll();
      return false;
    }
  }

  function connectStream(sessionId) {
    closeStream();
    if (!sessionId || state.activeSessionId !== sessionId) return;
    if (navigator.onLine === false) {
      setConnState('disconnected');
      showBanner('Device is offline. Will reconnect automatically when back online.', {
        tone: 'warn',
        actionLabel: 'Reconnect',
        onAction: () => reconcileAndReconnect(),
      });
      return;
    }

    setConnState(state.reconnectAttempts > 0 ? 'reconnecting' : 'connecting');
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/events?after=${encodeURIComponent(String(state.lastSeq))}`;
    const es = new EventSource(url);
    state.eventSource = es;

    es.onopen = () => {
      if (state.eventSource !== es || state.activeSessionId !== sessionId) return;
      state.reconnectAttempts = 0;
      setConnState('connected');
      hideBanner();
    };

    es.onmessage = (msgEvent) => {
      if (state.eventSource !== es || state.activeSessionId !== sessionId) return;
      let parsed;
      try {
        parsed = JSON.parse(msgEvent.data);
      } catch {
        return;
      }
      if (msgEvent.lastEventId && !parsed.seq) {
        const lid = Number(msgEvent.lastEventId);
        if (Number.isFinite(lid)) parsed.seq = lid;
      }
      const wasNearBottom = isChatNearBottom();
      const added = ingestEvent(parsed, { isLive: true });
      if (added) {
        renderHeader();
        renderSessionsList();
        renderJobBar();
        renderApprovalIndicators();
        renderChatTimeline();
        if (state.activeTab === 'approvals') renderApprovalsPanel();
        if (state.activeTab === 'terminal') renderTerminalPanel();
        if (wasNearBottom) scrollChatToBottom(false);
      }
    };

    es.onerror = () => {
      if (state.eventSource !== es || state.activeSessionId !== sessionId) return;
      closeStream();
      state.reconnectAttempts += 1;
      const delayMs = Math.min(15000, 1000 * Math.pow(2, Math.min(state.reconnectAttempts - 1, 4)));
      setConnState(navigator.onLine === false ? 'disconnected' : 'reconnecting');
      showBanner(
        navigator.onLine === false
          ? 'Connection lost (offline). Waiting to reconnect…'
          : `Stream interrupted. Reconnecting in ${Math.round(delayMs / 1000)}s without resubmitting your prompt…`,
        {
          tone: 'warn',
          actionLabel: 'Reconnect now',
          onAction: () => reconcileAndReconnect(),
        }
      );
      state.reconnectTimer = window.setTimeout(() => {
        reconcileAndReconnect();
      }, delayMs);
    };
  }

  async function reconcileAndReconnect() {
    if (!state.bootstrapped) {
      await bootstrap();
      return;
    }
    const sid = state.activeSessionId;
    if (!sid) {
      await bootstrap();
      return;
    }
    closeStream();
    setConnState('reconnecting');
    // On reconnect: fetch full session detail (reconciling missed events, jobs, approvals)
    // and resume SSE from lastSeq without resubmitting any prompt.
    const ok = await loadSessionDetail(sid, { resetEvents: false });
    if (ok && state.activeSessionId === sid) {
      connectStream(sid);
      if (state.activeTab === 'terminal') loadTerminal(false);
      if (state.activeTab === 'diff') loadDiff(false);
    } else if (state.activeSessionId === sid) {
      const delayMs = Math.min(15000, 2000 * Math.max(1, state.reconnectAttempts));
      state.reconnectAttempts += 1;
      state.reconnectTimer = window.setTimeout(() => reconcileAndReconnect(), delayMs);
    }
  }

  async function loadApprovals() {
    if (!state.activeSessionId) return;
    try {
      const data = await apiFetch(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/approvals`, {
        method: 'GET',
      });
      const g = await apiFetch(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/grants`, { method: 'GET' }).catch(() => null);
      if (g && Array.isArray(g.grants)) state.grants = g.grants;
      if (Array.isArray(data.approvals)) {
        state.approvals = data.approvals;
        renderApprovalIndicators();
        renderApprovalsPanel();
        renderChatTimeline();
        if (state.activeTab === 'terminal') renderTerminalPanel();
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not load approvals');
    }
  }

  async function loadDiff(showLoading = true) {
    if (!state.activeSessionId) {
      renderDiffPanel();
      return;
    }
    if (showLoading) {
      state.diffLoading = true;
      state.diffError = null;
      renderDiffPanel();
    }
    const sid = state.activeSessionId;
    try {
      const data = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/diff`, { method: 'GET' });
      if (state.activeSessionId !== sid) return;
      state.diff = {
        branch: data.branch || '',
        files: Array.isArray(data.files) ? data.files : [],
        diff: typeof data.diff === 'string' ? data.diff : '',
        worktree: data.worktree || '',
      };
      state.diffError = null;
    } catch (err) {
      if (state.activeSessionId !== sid) return;
      state.diffError = err instanceof Error ? err.message : 'Unable to load diff.';
    } finally {
      if (state.activeSessionId === sid) {
        state.diffLoading = false;
        renderDiffPanel();
      }
    }
  }

  async function loadTerminal(showLoading = true) {
    if (!state.activeSessionId) {
      renderTerminalPanel();
      return;
    }
    if (showLoading) {
      state.terminalLoading = true;
      state.terminalError = null;
      renderTerminalPanel();
    }
    const sid = state.activeSessionId;
    try {
      const data = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/terminal`, { method: 'GET' });
      if (state.activeSessionId !== sid) return;
      state.terminal = {
        output: typeof data.output === 'string' ? data.output : '',
        available: data.available !== false,
        reason: typeof data.reason === 'string' ? data.reason : '',
      };
      state.terminalError = null;
    } catch (err) {
      if (state.activeSessionId !== sid) return;
      state.terminalError = err instanceof Error ? err.message : 'Unable to load terminal output.';
    } finally {
      if (state.activeSessionId === sid) {
        state.terminalLoading = false;
        renderTerminalPanel();
      }
    }
  }

  async function loadResults(showLoading = true) {
    if (showLoading) {
      state.resultsLoading = true;
      state.resultsError = null;
      renderResultsPanel();
    }
    try {
      const data = await apiFetch('/api/results', { method: 'GET' });
      state.results = Array.isArray(data.results) ? data.results : [];
      state.resultsError = null;
    } catch (err) {
      state.resultsError = err instanceof Error ? err.message : 'Unable to load results.';
    } finally {
      state.resultsLoading = false;
      renderResultsPanel();
    }
  }

  /* -------------------------------------------------------------------------
   * Mutations
   * ------------------------------------------------------------------------- */
  async function handleCreateSession(ev) {
    ev.preventDefault();
    dom.newSessionError.hidden = true;

    const project = state.form.project;
    const agent = state.form.agent;
    const model = dom.selectModel.value || state.form.model;
    const mode = state.form.mode || 'ask';
    const title = dom.inputSessionTitle.value.trim();
    const worktree = Boolean(dom.chkWorktree.checked);

    if (!project) {
      dom.newSessionError.textContent = 'Select an available project first.';
      dom.newSessionError.hidden = false;
      return;
    }
    if (!agent) {
      dom.newSessionError.textContent = 'Select an available coding agent.';
      dom.newSessionError.hidden = false;
      return;
    }

    dom.btnCreateSessionSubmit.disabled = true;
    dom.btnCreateSessionSubmit.textContent = 'Starting…';

    try {
      const body = { project, agent, model, mode, worktree };
      if (title) body.title = title;
      const res = await apiFetch('/api/sessions', { method: 'POST', body });
      const created = res && res.session;
      if (!created || !created.id) {
        throw new Error('Server did not return a valid session.');
      }
      upsertSessionInList(created);
      closeNewSessionModal();
      dom.inputSessionTitle.value = '';
      dom.chkWorktree.checked = false;
      setActiveTab('chat');
      await openSession(created.id);
      showToast('Session created');
      dom.promptInput.focus();
    } catch (err) {
      dom.newSessionError.textContent = err instanceof Error ? err.message : 'Could not create session.';
      dom.newSessionError.hidden = false;
    } finally {
      dom.btnCreateSessionSubmit.disabled = false;
      dom.btnCreateSessionSubmit.textContent = 'Start session';
    }
  }

  async function handleSendPrompt(ev) {
    ev.preventDefault();
    await pendingFileReads;
    if (!state.activeSessionId || state.submittingPrompt) return;
    const prompt = dom.promptInput.value.trim();
    const files = state.pendingFiles.slice();
    if (!prompt && !files.length) return;
    const needsEmulator = Boolean(dom.chkNeedsEmulator.checked);
    state.submittingPrompt = true;
    updateComposerState();
    try {
      const body = { prompt };
      if (needsEmulator) body.needsEmulator = true;
      // Sent while the agent works: steer it instead of queueing behind it.
      if (getActiveJob()) body.steer = true;
      if (files.length) body.attachments = files.map((f) => ({ name: f.name, mime: f.mime, data: f.data }));
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/messages`, {
        method: 'POST',
        body,
      });
      if(dom.promptInput.value.trim()===prompt)dom.promptInput.value = '';
      autoResizeTextarea();
      state.pendingFiles = state.pendingFiles.filter((f) => !files.includes(f));
      renderPendingFiles();
      if (res && res.steered === 'added') showToast('Added to what the agent is doing now.');
      if (res && res.steered === 'interrupted') showToast('Stopped the current step; your message runs next in the same conversation.');
      if (res && res.job) {
        const existingIdx = state.jobs.findIndex((j) => j.id === res.job.id);
        if (existingIdx >= 0) state.jobs[existingIdx] = res.job;
        else state.jobs.push(res.job);
      }
      renderJobBar();
      scrollChatToBottom(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to send prompt.';
      showBanner(msg, {
        tone: 'error',
        actionLabel: 'Reconnect',
        onAction: () => reconcileAndReconnect(),
      });
    } finally {
      state.submittingPrompt = false;
      updateComposerState();
    }
  }

  let pendingFileReads = Promise.resolve();
  const MAX_FILE_BYTES = 10 * 1024 * 1024;
  function readAsBase64(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });
  }
  async function handleFilesPicked() {
    const picked = Array.from(dom.fileInput.files || []);
    dom.fileInput.value = '';
    await addPendingFiles(picked);
  }
  dom.promptInput.addEventListener('paste', (event) => {
    const images = Array.from(event.clipboardData?.items || []).filter((item) => item.kind === 'file' && item.type.startsWith('image/')).map((item) => item.getAsFile()).filter(Boolean);
    if (!images.length) return;
    event.preventDefault();
    const text = event.clipboardData.getData('text/plain');
    if (text) dom.promptInput.setRangeText(text, dom.promptInput.selectionStart, dom.promptInput.selectionEnd, 'end');
    void addPendingFiles(images);
  });
  function addPendingFiles(picked) {
    const target=state.pendingFiles;
    pendingFileReads = pendingFileReads.then(() => readPendingFiles(picked,target));
    return pendingFileReads;
  }
  async function readPendingFiles(picked,target) {
    for (const f of picked) {
      if (target.length >= 6) {
        showToast('Up to 6 files per message.');
        break;
      }
      if (f.size > MAX_FILE_BYTES) {
        showToast(`${f.name} is over 10 MB.`);
        continue;
      }
      try {
        target.push({ name: f.name || 'pasted-image.png', mime: f.type || 'text/plain', data: await readAsBase64(f) });
      } catch {
        showToast(`Couldn't read ${f.name}.`);
      }
    }
    renderPendingFiles();
  }
  function renderPendingFiles() {
    clear(dom.composerFiles);
    dom.composerFiles.hidden = !state.pendingFiles.length;
    state.pendingFiles.forEach((f, i) => {
      dom.composerFiles.appendChild(
        el('span', { className: 'file-chip' }, [
          el('span', { text: f.name, title: f.name }),
          el('button', {
            type: 'button',
            className: 'icon-btn',
            'aria-label': `Remove ${f.name}`,
            text: '×',
            onClick: () => {
              state.pendingFiles.splice(i, 1);
              renderPendingFiles();
            },
          }),
        ])
      );
    });
    updateComposerState();
  }
  function costLabel(metric) {
    if (!metric || !metric.samples) return 'No tokens reported';
    const usd = '$' + Number(metric.usd ?? 0).toFixed(4);
    return metric.unpriced ? 'Known cost ' + usd + ' + unpriced usage' : usd;
  }
  function paintUsageSummary() {
    const tokens = state.events.findLast((e) => e.type === 'usage' && e.data?.total)?.data.total;
    const price = state.activeSessionId && state.gpt?.conversation
      ? costLabel(state.gpt.conversation)
      : state.gpt?.month
        ? costLabel(state.gpt.month) + ' this month'
        : '';
    const base = tokens ? 'Usage · ' + Number(tokens.totalTokens).toLocaleString() + ' tokens' : 'Usage';
    $('session-usage').textContent = price ? base + ' · ' + price : base;
    $('session-breakdown').textContent = [
      tokens ? ['inputTokens', 'cachedInputTokens', 'outputTokens'].map((k, i) => Number(tokens[k] ?? 0).toLocaleString() + ' ' + ['input', 'cached', 'output'][i]).join(' · ') : '',
      state.gpt?.today ? 'Today ' + costLabel(state.gpt.today) : '',
    ].filter(Boolean).join(' · ');
  }
  function pct(v) {
    return v === null || v === undefined ? '—' : `${Number.isInteger(v) ? v : Number(v).toFixed(1)}% used`;
  }
  function resetText(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    const ms = d.getTime() - Date.now();
    if (ms > 0 && ms < 3600000) return `resets in ${Math.round(ms / 60000)} min`;
    if (ms > 0 && ms < 86400000) return `resets in ${Math.round(ms / 3600000)} h`;
    return `resets ${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`;
  }
  function renderUsage() {
    clear(dom.usageList);
    if (state.usageLoading && !state.usage) {
      dom.usageList.appendChild(el('p', { className: 'usage-sub', text: 'Reading usage…' }));
      return;
    }
    if (state.gpt) {
      const gpt = state.gpt;
      const box = el('div', {}, [
        el('div', { className: 'usage-agent', text: 'GPT · Amazon Bedrock' }),
        el('div', { className: 'usage-sub', text: costLabel(gpt.month) + ' estimated this month (UTC)' }),
        el('div', { className: 'usage-sub', text: 'Today: ' + costLabel(gpt.today) }),
        state.activeSessionId ? el('div', { className: 'usage-sub', text: 'This chat: ' + costLabel(gpt.conversation) }) : null,
        el('div', { className: 'usage-sub', text: Number(gpt.month?.input ?? 0).toLocaleString() + ' input · ' + Number(gpt.month?.output ?? 0).toLocaleString() + ' output tokens' }),
        gpt.unreportedJobs ? el('div', { className: 'usage-sub', text: gpt.unreportedJobs + ' GPT job(s) have no token report.' }) : null,
        ...(gpt.models || []).map((model) => el('div', { className: 'usage-sub', text: String(model.model).replace(/^(global\.|us\.)?openai\./, '') + ' · $' + Number(model.usd ?? 0).toFixed(4) })),
        gpt.note ? el('div', { className: 'usage-sub', text: gpt.note }) : null,
      ]);
      dom.usageList.appendChild(box);
    }
    for (const a of state.usage || []) {
      const name = { kiro: 'Kiro', cursor: 'Cursor', antigravity: 'Antigravity', codex: 'Codex' }[a.agent] || a.agent;
      const box = el('div', {}, [el('div', { className: 'usage-agent', text: [name, a.plan].filter(Boolean).join(' · ') })]);
      if (!a.ok) box.appendChild(el('div', { className: 'usage-sub', text: a.error || 'Not available' }));
      for (const m of a.meters || []) {
        const used = Math.max(0, Math.min(100, Number(m.usedPercent) || 0));
        const sub = [a.agent === 'kiro' ? m.detail : null, resetText(m.resetsAt)].filter(Boolean).join(' · ');
        box.appendChild(
          el('div', { className: 'usage-meter' }, [
            el('span', { text: m.label }),
            el('span', { text: pct(m.usedPercent) }),
            el('div', { className: `usage-bar${used >= 90 ? ' full' : ''}`, role: 'progressbar', 'aria-valuenow': String(used), 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': `${name} ${m.label}` }, [
              el('span', { style: `width:${used}%` }),
            ]),
            sub ? el('span', { className: 'usage-sub', text: sub }) : null,
          ])
        );
      }
      if (a.note) box.appendChild(el('div', { className: 'usage-sub', text: a.note }));
      dom.usageList.appendChild(box);
    }
  }
  let usageGeneration = 0;
  async function loadUsage(fresh) {
    const token = ++usageGeneration;
    const session = state.activeSessionId;
    state.usageLoading = true;
    dom.btnRefreshUsage.disabled = true;
    renderUsage();
    try {
      const query = new URLSearchParams();
      if (fresh) query.set('fresh', '1');
      if (session) query.set('session', session);
      const r = await apiFetch('/api/usage?' + query, { method: 'GET' });
      if (token !== usageGeneration) return;
      state.usage = Array.isArray(r && r.usage) ? r.usage : [];
      state.gpt = r && r.gpt ? r.gpt : null;
      paintUsageSummary();
    } catch (err) {
      if (token !== usageGeneration) return;
      state.usage = [{ agent: 'usage', ok: false, meters: [], error: err instanceof Error ? err.message : 'Could not read usage.' }];
    } finally {
      if (token === usageGeneration) {
        state.usageLoading = false;
        dom.btnRefreshUsage.disabled = false;
        renderUsage();
      }
    }
  }

  async function handleCreateProject() {
    const name = dom.newProjectName.value.trim();
    dom.newProjectError.hidden = true;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
      dom.newProjectError.textContent = 'Use letters, digits, dot, dash or underscore, starting with a letter or digit.';
      dom.newProjectError.hidden = false;
      return;
    }
    dom.btnCreateProject.disabled = true;
    dom.btnCreateProject.textContent = 'Creating…';
    try {
      const r = await apiFetch('/api/projects', { method: 'POST', body: { name, github: Boolean(dom.chkProjectGithub.checked) } });
      if (r && r.project) {
        state.projects = state.projects.filter((p) => p.id !== r.project.id).concat([r.project]);
        state.form.project = r.project.id;
      }
      dom.newProjectName.value = '';
      dom.chkProjectGithub.checked = false;
      dom.newProject.open = false;
      renderNewSessionModal();
      showToast(r && r.github && r.github.error ? `Created on the VM, but GitHub said: ${r.github.error}` : r && r.github && r.github.url ? `Created with a private GitHub repo: ${r.github.url}` : `Created ${name}.`);
    } catch (err) {
      dom.newProjectError.textContent = err instanceof Error ? err.message : 'Could not create the project.';
      dom.newProjectError.hidden = false;
    } finally {
      dom.btnCreateProject.disabled = false;
      dom.btnCreateProject.textContent = 'Create';
    }
  }
  async function handleCancelJob() {
    const activeJob = getActiveJob();
    if (!activeJob || state.cancellingJobId === activeJob.id) return;
    state.cancellingJobId = activeJob.id;
    renderJobBar();

    try {
      await apiFetch(`/api/jobs/${encodeURIComponent(activeJob.id)}/cancel`, {
        method: 'POST',
        body: {},
      });
      showToast('Cancellation requested');
    } catch (err) {
      state.cancellingJobId = null;
      renderJobBar();
      showToast(err instanceof Error ? err.message : 'Failed to cancel job');
    }
  }

  const approvalActions = window.CodingApprovalUI.createActions((path, body) => apiFetch(path, { method: 'POST', body }));

  async function resolveApproval(approvalId, decision) {
    if (!approvalId || state.resolvingApprovals.has(approvalId)) return;
    state.resolvingApprovals.add(approvalId);
    renderChatTimeline();
    renderApprovalsPanel();
    renderTerminalPanel();

    try {
      const item0 = state.approvals.find((a) => a.id === approvalId);
      const r = await approvalActions.decide(approvalId, decision, (item0 && item0.session_id) || state.activeSessionId);
      if (r.skipped) return;
      const item = state.approvals.find((a) => a.id === approvalId);
      if (item) {
        item.status = decision === 'deny' ? 'denied' : 'approved';
        item.decision = decision === 'always' ? 'always' : decision === 'deny' ? 'deny' : 'once';
      }
      showToast(decision === 'always' ? 'Approved and remembered for this session' : decision === 'approve' ? 'Approved once' : 'Denied');
      if (decision === 'always') loadApprovals();
      if (item && state.activeTab === 'approvals' && !getPendingApprovals().length) returnToChat();
    } catch (err) {
      showBanner(err instanceof Error ? err.message : 'Could not submit approval decision.', {
        tone: 'error',
        actionLabel: 'Refresh',
        onAction: () => loadApprovals(),
      });
    } finally {
      state.resolvingApprovals.delete(approvalId);
      renderApprovalIndicators();
      renderChatTimeline();
      renderApprovalsPanel();
      renderTerminalPanel();
    }
  }

  /** Session permission mode: Ask / Allow edits / Approve for me. Applies from the agent's next action. */
  function buildModeSection(s) {
    const current = modeInfo(s.mode).id;
    return el('section', { className: 'grants-section mode-section', 'aria-label': 'Permission mode for this session' }, [
      el('h3', { className: 'grants-title', text: 'Permission mode' }),
      el(
        'div',
        { className: 'choice-pills', role: 'radiogroup', 'aria-label': 'Permission mode' },
        MODES.map((m) =>
          el('button', {
            type: 'button',
            className: 'choice-pill',
            role: 'radio',
            'aria-checked': String(m.id === current),
            disabled: state.changingMode,
            text: m.label,
            onClick: () => changeMode(s.id, m.id),
          }),
        ),
      ),
      el('p', {
        className: 'grants-note',
        text:
          current === 'auto'
            ? 'Everything runs without asking, including git push, rm -rf, deploy and cloud commands, sudo or ssh, credential files and changes outside the project. Use it to let agents keep working while you are away.'
            : current === 'edits'
              ? 'File edits inside this project run without asking. Commands, deletes and network access still ask.'
              : 'Every edit and command asks you first.',
      }),
    ]);
  }
  async function changeMode(sessionId, mode) {
    const s = state.activeSession;
    if (!s || s.id !== sessionId || s.mode === mode || state.changingMode) return;
    state.changingMode = true;
    renderApprovalsPanel();
    try {
      const r = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/mode`, { method: 'POST', body: { mode } });
      if (r && r.session) {
        s.mode = r.session.mode;
        const listed = state.sessions.find((x) => x.id === sessionId);
        if (listed) listed.mode = r.session.mode;
      }
      state.form.mode = mode;
      if (r?.session?.mode === mode && state.activeSessionId === sessionId &&
          state.activeTab === 'approvals' && !getPendingApprovals().length) returnToChat();
      showToast(mode === 'auto' ? 'Approve for me is on. Nothing will ask, including risky actions.' : `Mode: ${modeInfo(mode).label}.`);
      loadApprovals();
    } catch (err) {
      showBanner(err instanceof Error ? err.message : 'Could not change the mode.', { tone: 'error' });
    } finally {
      state.changingMode = false;
      renderAll();
    }
  }

  async function revokeGrant(grantId) {
    if (!grantId || approvalActions.busy(grantId)) return;
    const p = approvalActions.revoke(grantId, state.activeSessionId);
    renderApprovalsPanel();
    try {
      const r = await p;
      if (r.skipped) return;
      state.grants = state.grants.filter((g) => g.id !== grantId);
      showToast('Revoked. The next matching action will ask again.');
    } catch (err) {
      showBanner(err instanceof Error ? err.message : 'Could not revoke.', { tone: 'error', actionLabel: 'Refresh', onAction: () => loadApprovals() });
    } finally {
      renderApprovalsPanel();
    }
  }

  async function handleTerminalCommand(ev) {
    ev.preventDefault();
    if (!state.activeSessionId || state.requestingTerminalCmd) return;
    const command = dom.terminalCmdInput.value.trim();
    if (!command) return;

    state.requestingTerminalCmd = true;
    dom.btnSendCmd.disabled = true;
    dom.btnSendCmd.textContent = 'Sending…';

    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/terminal`, {
        method: 'POST',
        body: { command },
      });
      dom.terminalCmdInput.value = '';
      if (res && res.approval) {
        upsertApproval(res.approval);
        renderApprovalIndicators();
        renderTerminalPanel();
        renderApprovalsPanel();
        showToast(
          res.approval.status === 'approved' && res.approval.decision === 'grant'
            ? 'Running: you chose Always approve for this exact command in this session'
            : 'Command queued — review and approve to execute'
        );
      }
    } catch (err) {
      showBanner(err instanceof Error ? err.message : 'Unable to request terminal command.', {
        tone: 'error',
        actionLabel: 'Dismiss',
        onAction: () => hideBanner(),
      });
    } finally {
      state.requestingTerminalCmd = false;
      dom.btnSendCmd.disabled = false;
      dom.btnSendCmd.textContent = 'Request';
    }
  }

  /* -------------------------------------------------------------------------
   * Rendering
   * ------------------------------------------------------------------------- */
  function renderAll() {
    renderHeader();
    renderSessionsList();
    renderApprovalIndicators();
    renderJobBar();
    renderChatTimeline();
    updateComposerState();
    if (state.activeTab === 'approvals') renderApprovalsPanel();
    if (state.activeTab === 'diff') renderDiffPanel();
    if (state.activeTab === 'terminal') renderTerminalPanel();
    if (state.activeTab === 'results') renderResultsPanel();
  }

  function renderHeader() {
    if (state.user) {
      const label = state.user.name ? `${state.user.name} (${state.user.login})` : state.user.login;
      dom.ownerBadge.textContent = label || 'Owner';
    } else if (state.bootstrapError) {
      dom.ownerBadge.textContent = 'Not connected';
    } else {
      dom.ownerBadge.textContent = 'Connecting…';
    }

    const s = state.activeSession;
    $('permission-link').hidden=!s;
    if(s) $('permission-link').textContent=modeInfo(s.mode).label+' ▾';
    if (s) {
      dom.activeSessionTitle.textContent = s.title || `${s.project} session`;
      const parts = [s.project, s.agent, s.model];
      if (s.worktree_branch) parts.push(`⎇ ${s.worktree_branch}`);
      dom.activeSessionMeta.textContent = parts.filter(Boolean).join(' · ');
    } else if (!state.bootstrapped && !state.bootstrapError) {
      dom.activeSessionTitle.textContent = 'Companion Coding';
      dom.activeSessionMeta.textContent = 'Loading workspace…';
    } else if (state.bootstrapError) {
      dom.activeSessionTitle.textContent = 'Companion Coding';
      dom.activeSessionMeta.textContent = 'Disconnected';
    } else {
      dom.activeSessionTitle.textContent = 'Companion Coding';
      dom.activeSessionMeta.textContent = 'Select or start a coding session';
    }
  }

  function renderSessionsList() {
    clear(dom.sessionsList);

    if (!state.bootstrapped && !state.bootstrapError) {
      for (let i = 0; i < 4; i += 1) {
        dom.sessionsList.appendChild(el('div', { className: 'skeleton', style: 'height: 62px;' }));
      }
      return;
    }

    if (!state.sessions.length) {
      dom.sessionsList.appendChild(
        el('div', { className: 'empty-state' }, [
          el('p', { className: 'empty-state-title', text: 'No sessions yet' }),
          el('p', { className: 'empty-state-body', text: 'Create a session to pick a project, agent, and model.' }),
        ])
      );
      return;
    }

    const query=$('search-sessions').value.toLowerCase().trim();
    const matches=state.sessions.filter(s=>[s.title,s.project,s.agent,s.model].join(' ').toLowerCase().includes(query));
    if(!matches.length)dom.sessionsList.append(el('p',{text:'No matching sessions'}));
    for (const s of matches) {
      const isActive = s.id === state.activeSessionId;
      const item = el(
        'button',
        {
          type: 'button',
          role: 'listitem',
          className: `session-item${isActive ? ' active' : ''}`,
          'aria-current': isActive ? 'true' : undefined,
          onClick: () => openSession(s.id),
        },
        [
          el('div', { className: 'session-item-top' }, [
            el('span', { className: 'session-item-title', text: s.title || `${s.project} · ${s.agent}` }),
            el('span', {
              className: 'status-dot',
              dataset: { status: s.status || 'idle' },
              title: s.status || 'idle',
            }),
          ]),
          el('div', { className: 'session-item-meta' }, [
            el('span', { text: s.project }),
            el('span', { text: '·' }),
            el('span', { text: s.agent }),
            s.updated_at ? el('span', { text: `· ${formatRelativeTime(s.updated_at)}` }) : null,
          ]),
        ]
      );
      dom.sessionsList.appendChild(item);
    }
  }

  function renderApprovalIndicators() {
    const pending = getPendingApprovals();
    const count = pending.length;

    dom.tabApprovalsBadge.hidden = count === 0;
    dom.tabApprovalsBadge.textContent = String(count);
    dom.sidebarPendingDot.hidden = count === 0;

    if (count > 0 && state.activeTab !== 'approvals') {
      dom.approvalStrip.hidden = false;
      dom.approvalStripText.textContent =
        count === 1 ? `Approval required: ${pending[0].title || pending[0].kind}` : `${count} approvals pending review`;
    } else {
      dom.approvalStrip.hidden = true;
    }
  }

  function renderJobBar() {
    const activeJob = getActiveJob();
    if (!activeJob) {
      dom.jobBar.hidden = true;
      return;
    }
    dom.jobBar.hidden = false;
    const cancelling = state.cancellingJobId === activeJob.id;
    dom.jobStatusText.textContent = cancelling
      ? 'Cancelling job…'
      : activeJob.status === 'queued'
      ? 'Queued — waiting for worker…'
      : 'Agent running…';
    dom.btnCancelJob.disabled = cancelling;
    dom.btnCancelJob.textContent = cancelling ? 'Cancelling…' : 'Cancel';
  }

  function buildApprovalCard(approval) {
    const live = state.approvals.find((a) => a.id === approval.id) || approval;
    return window.CodingApprovalUI.buildApprovalCard(el, live, {
      busy: state.resolvingApprovals.has(live.id),
      onDecide: (decision) => resolveApproval(live.id, decision),
    });
  }

  function buildTimelineItems() {
    const items = [];
    const tools = new Map();
    for (const ev of state.events) {
      if (THOUGHT_TYPES.has(ev.type) || ev.type === 'usage') continue;
      const d = ev.data || {};

      if (ev.type === 'assistant') {
        const text = typeof d === 'string' ? d : String(d.text ?? '');
        const isDelta = Boolean(d && d.delta);
        const prev = items[items.length - 1];
        if (prev && prev.kind === 'assistant' && prev.job_id === ev.job_id) {
          if (isDelta) {
            prev.text += text;
            prev.hadDelta = true;
            prev.ts = ev.ts;
            continue;
          }
          if (prev.hadDelta) {
            if (text) prev.text = text;
            prev.hadDelta = false;
            prev.ts = ev.ts;
            continue;
          }
        }
        if (text) {
          items.push({ kind: 'assistant', text, ts: ev.ts, job_id: ev.job_id, hadDelta: isDelta });
        }
        continue;
      }

      if (ev.type === 'user') {
        const text = typeof d === 'string' ? d : String(d.text ?? '');
        const files = Array.isArray(d.attachments) ? d.attachments.map((f) => String(f && f.name ? f.name : '')).filter(Boolean) : [];
        if (text || files.length) items.push({ kind: 'user', text, files, steered: Boolean(d.steer), ts: ev.ts, job_id: ev.job_id });
        continue;
      }

      if (ev.type === 'tool') {
        const key = JSON.stringify([ev.job_id, d.id ?? ev.seq]);
        let tool = tools.get(key);
        if (!tool) {
          let group = items.at(-1);
          if (group?.kind !== 'tools' || group.job !== ev.job_id) {
            group = {kind:'tools', job:ev.job_id, key, steps:[]};
            items.push(group);
          }
          tool = {};
          group.steps.push(tool);
          tools.set(key, tool);
        }
        tool.title = String(d.title || tool.title || 'Tool execution');
        tool.status = d.status || tool.status;
        if (d.detail) tool.detail = typeof d.detail === 'string' ? d.detail : JSON.stringify(d.detail, null, 2);
        continue;
      }

      if (ev.type === 'approval' && d.approval) {
        // Avoid duplicating same approval card inline if already shown in timeline
        const existingIdx = items.findIndex((it) => it.kind === 'approval' && it.approval.id === d.approval.id);
        if (existingIdx >= 0) {
          items[existingIdx].approval = d.approval;
        } else {
          items.push({ kind: 'approval', approval: d.approval, ts: ev.ts });
        }
        continue;
      }

      if (ev.type === 'error') {
        items.push({
          kind: 'error',
          message: String(d.message || d.error || d.text || 'An error occurred.'),
          ts: ev.ts,
        });
        continue;
      }

      if (ev.type === 'status') {
        const st = String(d.status || '');
        if (['failed','cancelled','interrupted'].includes(st)) {
          items.push({ kind: 'status', status: st, ts: ev.ts });
        }
        continue;
      }

      if (ev.type === 'terminal') {
        const text = typeof d === 'string' ? d : String(d.text ?? '');
        if (!text) continue;
        const prev = items[items.length - 1];
        if (prev && prev.kind === 'terminal') {
          prev.text += text;
          prev.ts = ev.ts;
        } else {
          items.push({ kind: 'terminal', text, ts: ev.ts });
        }
        continue;
      }

      if (ev.type === 'result') {
        items.push({ kind: 'result', data: d, ts: ev.ts });
        continue;
      }

      // Tolerate unknown event types safely (strip any thought fields)
      const safeCopy = {};
      if (d && typeof d === 'object') {
        for (const [k, v] of Object.entries(d)) {
          if (!THOUGHT_TYPES.has(k.toLowerCase())) safeCopy[k] = v;
        }
      }
      const readable =
        safeCopy.message ||
        safeCopy.text ||
        safeCopy.summary ||
        safeCopy.title ||
        '';
      if (readable) {
        items.push({ kind: 'unknown', type: ev.type, text: String(readable), ts: ev.ts });
      }
    }
    return items;
  }

  function renderChatTimeline() {
    const expanded = new Set([...dom.chatTimeline.querySelectorAll('details[open]')].map(d=>d.dataset.key));
    paintUsageSummary();

    clear(dom.chatTimeline);

    if (!state.bootstrapped && !state.bootstrapError) {
      dom.chatTimeline.appendChild(el('div', { className: 'skeleton', style: 'height: 120px;' }));
      dom.chatTimeline.appendChild(el('div', { className: 'skeleton', style: 'height: 76px; width: 78%;' }));
      return;
    }

    if (state.bootstrapError && !state.activeSession) {
      dom.chatTimeline.appendChild(
        el('div', { className: 'empty-state' }, [
          el('h2', { className: 'empty-state-title', text: 'Unable to connect' }),
          el('p', { className: 'empty-state-body', text: state.bootstrapError }),
          el('button', {
            type: 'button',
            className: 'pill-btn pill-btn-primary',
            text: 'Retry connection',
            onClick: () => bootstrap(),
          }),
        ])
      );
      return;
    }

    if (!state.activeSession) {
      const defAgent = pickDefaultAgent(state.agents);
      const defModel = pickDefaultModel(defAgent);
      dom.chatTimeline.appendChild(
        el('div', { className: 'hero-card' }, [
          el('h2', { className: 'hero-card-title', text: 'Code from anywhere.' }),
          el('p', {
            className: 'hero-card-body',
            text: defAgent
              ? `Start a session on your workstation repositories. Defaults to ${defAgent.name}${defModel ? ` (${defModel})` : ''}.`
              : 'Start a coding session on your workstation repositories.',
          }),
          el('div', { className: 'hero-card-actions' }, [
            el('button', {
              type: 'button',
              className: 'pill-btn pill-btn-primary',
              text: 'New session',
              onClick: () => openNewSessionModal(),
            }),
            el('button', {
              type: 'button',
              className: 'pill-btn',
              text: 'View results',
              onClick: () => setActiveTab('results'),
            }),
          ]),
        ])
      );
      return;
    }

    const items = buildTimelineItems();
    if (!items.length) {
      dom.chatTimeline.appendChild(
        el('div', { className: 'hero-card' }, [
          el('h2', { className: 'hero-card-title', text: state.activeSession.title || state.activeSession.project }),
          el('p', {
            className: 'hero-card-body',
            text: `Ready with ${state.activeSession.agent} (${state.activeSession.model}) in ${modeInfo(state.activeSession.mode).long} mode. Send a prompt below to begin.`,
          }),
        ])
      );
      return;
    }

    for (const item of items) {
      if (item.kind === 'user') {
        dom.chatTimeline.appendChild(
          el('div', { className: 'msg-row msg-user' }, [
            el('div', { className: 'msg-bubble' }, [
              item.steered ? el('span', { className: 'msg-steer', text: 'sent while working' }) : null,
              item.text ? el('p', { style: 'margin:0;white-space:pre-wrap;', text: item.text }) : null,
              item.files && item.files.length ? el('p', { className: 'msg-files', text: `📎 ${item.files.join(', ')}` }) : null,
            ]),
            item.ts ? el('span', { className: 'msg-time', text: formatShortTime(item.ts) }) : null,
          ])
        );
      } else if (item.kind === 'assistant') {
        dom.chatTimeline.appendChild(
          el('div', { className: 'msg-row msg-assistant' }, [
            el('div', { className: 'msg-bubble' }, [
              el('div',{className:'reply-byline'},[
                {codex:'Codex',antigravity:'AGY',kiro:'Kiro',cursor:'Cursor'}[state.activeSession.agent]||'Assistant',
                item.ts?el('time',{text:formatShortTime(item.ts)}):null,
                el('button',{type:'button',className:'reply-copy',text:'Copy',onClick:()=>copyText(item.text,'Reply copied')})
              ]),
              renderMarkdown(item.text)
            ]),
          ])
        );
      } else if (item.kind === 'tools') {
        const failed = item.steps.filter(t=>['failed','denied'].includes(t.status)).length;
        const running = item.steps.some(t=>['running','pending','in_progress'].includes(t.status));
        const label = item.steps.length + (item.steps.length===1?' action':' actions') +
          (failed?' · '+failed+' failed':'') + (running?' · Working…':'');
        const group = el('details',{className:'action-log',dataset:{key:item.key},open:expanded.has(item.key)},[el('summary',{text:label})]);
        item.steps.forEach((step,i)=>{
          const key=item.key+':'+i;
          group.append(el('details',{dataset:{key},open:expanded.has(key)},[
            el('summary',{text:[step.status,step.title].filter(Boolean).join(' · ')}),
            step.detail ? el('pre',{className:'tool-detail-pre',text:step.detail}) : null
          ]));
        });
        dom.chatTimeline.append(group);
      } else if (item.kind === 'approval') {
        dom.chatTimeline.appendChild(buildApprovalCard(item.approval));
      } else if (item.kind === 'error') {
        dom.chatTimeline.appendChild(el('div', { className: 'event-error-card', role: 'alert', text: item.message }));
      } else if (item.kind === 'terminal') {
        dom.chatTimeline.appendChild(
          el('div', { className: 'event-terminal-card' }, [
            el('div', { className: 'event-terminal-label', text: 'Terminal output' }),
            el('pre', { className: 'code-block-pre', style: 'padding:4px 0 0;', text: item.text }),
          ])
        );
      } else if (item.kind === 'result') {
        const title = item.data.title || 'Build / Run Result';
        const summary = item.data.summary || item.data.message || 'Open Results for details.';
        dom.chatTimeline.appendChild(
          el('div', { className: 'result-card', style: 'max-width:680px;' }, [
            el('div', { className: 'result-top' }, [
              el('h3', { className: 'result-title', text: String(title) }),
              item.data.status ? el('span', { className: `badge badge-${String(item.data.status).toLowerCase()}`, text: String(item.data.status) }) : null,
            ]),
            el('p', { className: 'result-summary', text: String(summary) }),
            el('div', null, [
              el('button', {
                type: 'button',
                className: 'chip-btn',
                text: 'Open Results',
                onClick: () => setActiveTab('results'),
              }),
            ]),
          ])
        );
      } else if (item.kind === 'status') {
        dom.chatTimeline.appendChild(
          el('div', { className: 'event-pill-row' }, [
            el('span', { className: 'status-dot', dataset: { status: item.status } }),
            el('span', { text: `Job ${item.status}` }),
            item.ts ? el('span', { text: `· ${formatShortTime(item.ts)}` }) : null,
          ])
        );
      } else if (item.kind === 'unknown') {
        dom.chatTimeline.appendChild(
          el('div', { className: 'surface-card', style: 'max-width:680px;padding:10px 14px;' }, [
            el('div', { className: 'section-caption', text: item.type }),
            el('div', { style: 'font-size:13px;margin-top:4px;overflow-wrap:anywhere;', text: item.text }),
          ])
        );
      }
    }
    updateScrollBottomVisibility();
  }

  function renderApprovalsPanel() {
    clear(dom.approvalsContainer);
    if (!state.activeSession) {
      dom.approvalsContainer.appendChild(
        el('div', { className: 'empty-state' }, [
          el('p', { className: 'empty-state-title', text: 'No session selected' }),
          el('p', { className: 'empty-state-body', text: 'Open or start a session to review action approvals.' }),
        ])
      );
      return;
    }

    dom.approvalsContainer.appendChild(buildModeSection(state.activeSession));
    dom.approvalsContainer.appendChild(
      window.CodingApprovalUI.buildGrantsSection(el, state.grants, { busy: (id) => approvalActions.busy(id), onRevoke: (id) => revokeGrant(id) })
    );

    if (!state.approvals.length) {
      dom.approvalsContainer.appendChild(
        el('div', { className: 'empty-state' }, [
          el('p', { className: 'empty-state-title', text: 'No approvals yet' }),
          el('p', {
            className: 'empty-state-body',
            text: 'When the agent or terminal requests a privileged action, it will appear here for explicit approval.',
          }),
        ])
      );
      return;
    }

    const sorted = state.approvals.slice().sort((a, b) => {
      if (a.status === 'pending' && b.status !== 'pending') return -1;
      if (a.status !== 'pending' && b.status === 'pending') return 1;
      return 0;
    });

    for (const ap of sorted) {
      dom.approvalsContainer.appendChild(buildApprovalCard(ap));
    }
  }

  function renderDiffPanel() {
    clear(dom.diffContainer);
    if (!state.activeSession) {
      dom.diffBranchMeta.textContent = 'Select a session to inspect git changes';
      dom.tabDiffBadge.hidden = true;
      dom.diffContainer.appendChild(
        el('div', { className: 'empty-state' }, [
          el('p', { className: 'empty-state-title', text: 'No session selected' }),
          el('p', { className: 'empty-state-body', text: 'Choose a session to inspect changed files and unified diffs.' }),
        ])
      );
      return;
    }

    if (state.diffLoading) {
      dom.diffContainer.appendChild(el('div', { className: 'skeleton', style: 'height: 90px;' }));
      dom.diffContainer.appendChild(el('div', { className: 'skeleton', style: 'height: 220px;' }));
      return;
    }

    if (state.diffError) {
      dom.diffContainer.appendChild(
        el('div', { className: 'empty-state' }, [
          el('p', { className: 'empty-state-title', text: 'Could not load diff' }),
          el('p', { className: 'empty-state-body', text: state.diffError }),
          el('button', {
            type: 'button',
            className: 'pill-btn pill-btn-primary',
            text: 'Retry',
            onClick: () => loadDiff(true),
          }),
        ])
      );
      return;
    }

    if (!state.diff) {
      dom.diffContainer.appendChild(
        el('div', { className: 'empty-state' }, [
          el('p', { className: 'empty-state-title', text: 'Inspect workspace diff' }),
          el('button', {
            type: 'button',
            className: 'pill-btn pill-btn-primary',
            text: 'Load diff',
            onClick: () => loadDiff(true),
          }),
        ])
      );
      return;
    }

    const { branch, files, diff, worktree } = state.diff;
    dom.diffBranchMeta.textContent = worktree
      ? `Branch ${branch || 'HEAD'} · worktree ${worktree}`
      : `Branch ${branch || 'HEAD'} · ${files.length} changed file${files.length === 1 ? '' : 's'}`;

    dom.tabDiffBadge.hidden = files.length === 0;
    dom.tabDiffBadge.textContent = String(files.length);

    if (!files.length && !diff.trim()) {
      dom.diffContainer.appendChild(
        el('div', { className: 'empty-state' }, [
          el('p', { className: 'empty-state-title', text: 'Working tree clean' }),
          el('p', { className: 'empty-state-body', text: 'No modified or untracked files in this session workspace.' }),
        ])
      );
      return;
    }

    if (files.length) {
      const fileList = el('div', { className: 'file-list' });
      for (const f of files) {
        fileList.appendChild(
          el('div', { className: 'file-row' }, [
            el('span', { className: 'file-path', text: f.path, title: f.path }),
            el('span', { className: 'file-status', text: f.status || 'M' }),
          ])
        );
      }
      dom.diffContainer.appendChild(fileList);
    }

    if (diff.trim()) {
      const box = el('div', { className: 'diff-code-box', role: 'region', 'aria-label': 'Unified git diff' });
      const lines = diff.replace(/\r\n?/g, '\n').split('\n');
      for (const line of lines) {
        let cls = 'diff-line';
        if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('index ')) {
          cls += ' diff-line-meta';
        } else if (line.startsWith('@@')) {
          cls += ' diff-line-hunk';
        } else if (line.startsWith('+')) {
          cls += ' diff-line-add';
        } else if (line.startsWith('-')) {
          cls += ' diff-line-del';
        }
        box.appendChild(el('span', { className: cls, text: line || ' ' }));
      }
      dom.diffContainer.appendChild(box);
    }
  }

  function renderTerminalPanel() {
    clear(dom.terminalPendingBox);
    const hasSession = Boolean(state.activeSession);
    dom.terminalCmdInput.disabled = !hasSession || state.terminal.available === false;
    dom.btnSendCmd.disabled = !hasSession || state.terminal.available === false || state.requestingTerminalCmd;

    if (!hasSession) {
      dom.terminalStatusMeta.textContent = 'Select a session to view terminal output';
      dom.terminalOutput.textContent = 'No active session.';
      dom.terminalPendingBox.hidden = true;
      return;
    }

    if (state.terminalError) {
      dom.terminalStatusMeta.textContent = state.terminalError;
    } else if (state.terminal.available === false) {
      dom.terminalStatusMeta.textContent = state.terminal.reason || 'Terminal unavailable for this session.';
    } else {
      dom.terminalStatusMeta.textContent = 'Commands require explicit approval before executing.';
    }

    // Show pending terminal/command approvals inline so owner can approve right from Terminal tab
    const pendingCmds = getPendingApprovals();
    if (pendingCmds.length) {
      dom.terminalPendingBox.hidden = false;
      const stack = el('div', { className: 'stack-gap' });
      for (const ap of pendingCmds) {
        stack.appendChild(buildApprovalCard(ap));
      }
      dom.terminalPendingBox.appendChild(stack);
    } else {
      dom.terminalPendingBox.hidden = true;
    }

    if (state.terminalLoading && !state.terminal.output) {
      dom.terminalOutput.textContent = 'Loading terminal output…';
    } else if (state.terminal.output) {
      dom.terminalOutput.textContent = state.terminal.output;
      dom.terminalOutput.scrollTop = dom.terminalOutput.scrollHeight;
    } else if (state.terminal.available === false) {
      dom.terminalOutput.textContent = state.terminal.reason || 'Terminal is currently unavailable.';
    } else {
      dom.terminalOutput.textContent = 'No terminal output yet. Request a command below — it will wait for your approval before running.';
    }
  }

  function renderResultsPanel() {
    clear(dom.resultsContainer);

    if (state.resultsLoading) {
      dom.resultsContainer.appendChild(el('div', { className: 'skeleton', style: 'height: 110px;' }));
      dom.resultsContainer.appendChild(el('div', { className: 'skeleton', style: 'height: 110px;' }));
      return;
    }

    if (state.resultsError) {
      dom.resultsContainer.appendChild(
        el('div', { className: 'empty-state' }, [
          el('p', { className: 'empty-state-title', text: 'Could not load results' }),
          el('p', { className: 'empty-state-body', text: state.resultsError }),
          el('button', {
            type: 'button',
            className: 'pill-btn pill-btn-primary',
            text: 'Retry',
            onClick: () => loadResults(true),
          }),
        ])
      );
      return;
    }

    const list = Array.isArray(state.results) ? state.results : [];
    if (!list.length) {
      dom.resultsContainer.appendChild(
        el('div', { className: 'empty-state' }, [
          el('p', { className: 'empty-state-title', text: 'No build results yet' }),
          el('p', {
            className: 'empty-state-body',
            text: 'Completed build summaries and sanitized artifacts will appear here.',
          }),
        ])
      );
      return;
    }

    for (const res of list) {
      const status = String(res.status || 'ok');
      const card = el('article', { className: 'result-card' }, [
        el('div', { className: 'result-top' }, [
          el('h3', { className: 'result-title', text: res.title || res.id || 'Result' }),
          el('span', { className: `badge badge-${status.toLowerCase()}`, text: status }),
        ]),
        res.summary ? el('p', { className: 'result-summary', text: String(res.summary) }) : null,
      ]);

      const artifacts = Array.isArray(res.artifacts) ? res.artifacts : [];
      if (artifacts.length) {
        const chips = el('div', { className: 'artifact-chips' });
        for (const art of artifacts) {
          chips.appendChild(
            el('button', {
              type: 'button',
              className: 'artifact-chip',
              text: art.label || art.id || 'Artifact',
              onClick: () => openArtifactModal(art),
            })
          );
        }
        card.appendChild(chips);
      }

      dom.resultsContainer.appendChild(card);
    }
  }

  /* -------------------------------------------------------------------------
   * New Session Modal Rendering
   * ------------------------------------------------------------------------- */
  function renderNewSessionModal() {
    initFormDefaults();
    clear(dom.projectPickerList);
    clear(dom.selectProject);
    clear(dom.agentPickerPills);
    clear(dom.selectModel);

    // Projects
    if (!state.projects.length) {
      dom.projectPickerList.appendChild(el('p', { className: 'field-note', text: 'No projects reported by server.' }));
    } else {
      for (const p of state.projects) {
        const selected = state.form.project === p.id && !p.external;
        const metaParts = [];
        if (p.external) metaParts.push(p.reason || 'External — unavailable');
        else {
          if (p.branch) metaParts.push(p.branch);
          if (p.dirty) metaParts.push('dirty');
        }
        const card = el(
          'button',
          {
            type: 'button',
            role: 'radio',
            className: 'project-card',
            disabled: Boolean(p.external),
            'aria-checked': String(selected),
            title: p.reason || p.name,
            onClick: () => {
              state.form.project = p.id;
              renderNewSessionModal();
            },
          },
          [
            el('span', { className: 'project-card-name', text: p.name || p.id }),
            el('span', { className: 'project-card-meta', text: metaParts.join(' · ') || 'Ready' }),
          ]
        );
        dom.projectPickerList.appendChild(card);

        dom.selectProject.appendChild(
          el('option', { value: p.id, disabled: Boolean(p.external), selected, text: p.name || p.id })
        );
      }
    }

    // Agents
    let selectedAgentObj = null;
    const notes = [];
    for (const a of state.agents) {
      const selected = state.form.agent === a.id;
      if (selected) selectedAgentObj = a;
      if (!a.available && a.reason) notes.push(`${a.name || a.id}: ${a.reason}`);
      const pill = el('button', {
        type: 'button',
        role: 'radio',
        className: 'choice-pill',
        disabled: !a.available,
        'aria-checked': String(selected),
        title: a.reason || a.name,
        text: a.name || a.id,
        onClick: () => {
          state.form.agent = a.id;
          state.form.model = pickDefaultModel(a);
          renderNewSessionModal();
        },
      });
      dom.agentPickerPills.appendChild(pill);
    }

    if (notes.length) {
      dom.agentPickerNote.hidden = false;
      dom.agentPickerNote.textContent = notes.join(' · ');
    } else {
      dom.agentPickerNote.hidden = true;
    }

    // Models for selected agent
    const models = selectedAgentObj && Array.isArray(selectedAgentObj.models) ? selectedAgentObj.models : [];
    if (!models.length) {
      const fallback = state.form.model || (selectedAgentObj && selectedAgentObj.defaultModel) || 'default';
      dom.selectModel.appendChild(el('option', { value: fallback, selected: true, text: fallback }));
      state.form.model = fallback;
    } else {
      for (const m of models) {
        const isSel = m.id === state.form.model;
        dom.selectModel.appendChild(el('option', { value: m.id, selected: isSel, text: m.name || m.id }));
      }
    }

    // Mode pills
    Array.from(dom.modePickerPills.querySelectorAll('.choice-pill')).forEach((btn) => {
      btn.setAttribute('aria-checked', String(btn.dataset.mode === state.form.mode));
    });
  }

  async function openNewSessionModal() {
    closeDrawer();
    dom.newSessionError.hidden = true;
    renderNewSessionModal();
    dom.modalNewSession.hidden = false;
    await refreshProjectsAndAgents();
    if (!dom.modalNewSession.hidden) renderNewSessionModal();
  }

  function closeNewSessionModal() {
    dom.modalNewSession.hidden = true;
  }

  /* -------------------------------------------------------------------------
   * Artifact Viewer Modal
   * ------------------------------------------------------------------------- */
  async function openArtifactModal(artifact) {
    const rawUrl =
      artifact.url && isSafeArtifactUrl(artifact.url)
        ? artifact.url
        : `/api/artifacts/${encodeURIComponent(artifact.id)}`;

    dom.modalArtifactTitle.textContent = artifact.label || artifact.id || 'Artifact';
    dom.modalArtifactMime.textContent = artifact.mime || '';
    dom.btnArtifactOpen.href = rawUrl;
    clear(dom.modalArtifactBody);
    dom.modalArtifactBody.appendChild(el('div', { className: 'skeleton', style: 'height: 160px;' }));
    dom.modalArtifact.hidden = false;

    const mime = String(artifact.mime || '').toLowerCase();
    if (mime.startsWith('image/')) {
      clear(dom.modalArtifactBody);
      dom.modalArtifactBody.appendChild(
        el('img', {
          src: rawUrl,
          alt: artifact.label || 'Artifact preview',
        })
      );
      return;
    }

    if (mime.startsWith('text/') || mime.includes('json') || mime.includes('xml') || mime.includes('markdown') || !mime) {
      try {
        const res = await fetch(rawUrl, { credentials: 'same-origin' });
        if (!res.ok) throw new Error(`Unable to fetch artifact (HTTP ${res.status})`);
        const text = await res.text();
        clear(dom.modalArtifactBody);
        dom.modalArtifactBody.appendChild(el('pre', { className: 'artifact-pre', text }));
      } catch (err) {
        clear(dom.modalArtifactBody);
        dom.modalArtifactBody.appendChild(
          el('div', { className: 'form-error', text: err instanceof Error ? err.message : 'Failed to load artifact.' })
        );
      }
      return;
    }

    clear(dom.modalArtifactBody);
    dom.modalArtifactBody.appendChild(
      el('div', { className: 'empty-state' }, [
        el('p', { className: 'empty-state-title', text: 'Binary artifact' }),
        el('p', { className: 'empty-state-body', text: `Use "Open raw" to download or inspect this ${mime} file.` }),
      ])
    );
  }

  function closeArtifactModal() {
    dom.modalArtifact.hidden = true;
    clear(dom.modalArtifactBody);
  }

  /* -------------------------------------------------------------------------
   * Navigation, Tabs, Drawer, Composer & Viewport Helpers
   * ------------------------------------------------------------------------- */
  function showTools(open){
    $('tool-tabs').hidden=!open;
    $('workspace-tools').setAttribute('aria-expanded',String(open));
  }
  $('workspace-tools').onclick=()=>showTools($('tool-tabs').hidden);
  function returnToChat() {
    setActiveTab('chat');
    dom.chatScroll.focus({preventScroll:true});
  }
  $('back-chat').onclick=returnToChat;
  $('permission-link').onclick=()=>setActiveTab('approvals');
  $('search-sessions').oninput=renderSessionsList;

  new ResizeObserver(()=>dom.panelChat.style.setProperty('--composer-height',dom.composerWrap.offsetHeight+'px')).observe(dom.composerWrap);
  function setActiveTab(tab) {
    state.activeTab = tab;
    $('back-chat').hidden=tab==='chat';
    $('workspace-tools').textContent=tab==='chat'?'Tools':$('tab-'+tab).firstElementChild.textContent;
    showTools(false);
    dom.tabButtons.forEach((btn) => {
      btn.setAttribute('aria-selected', String(btn.dataset.tab === tab));
    });

    dom.panelChat.hidden = tab !== 'chat';
    dom.panelApprovals.hidden = tab !== 'approvals';
    dom.panelDiff.hidden = tab !== 'diff';
    dom.panelTerminal.hidden = tab !== 'terminal';
    dom.panelResults.hidden = tab !== 'results';

    renderApprovalIndicators();

    if (tab === 'approvals') {
      renderApprovalsPanel();
      if (state.activeSessionId) loadApprovals();
    } else if (tab === 'diff') {
      loadDiff(state.diff === null);
    } else if (tab === 'terminal') {
      loadTerminal(!state.terminal.output);
    } else if (tab === 'results') {
      loadResults(state.results === null);
    }
  }

  function openDrawer() {
    state.drawerOpen = true;
    dom.sidebar.classList.add('open');
    dom.scrim.hidden = false;
    window.requestAnimationFrame(() => dom.scrim.classList.add('visible'));
    dom.btnOpenSidebar.setAttribute('aria-expanded', 'true');
  }

  function closeDrawer() {
    state.drawerOpen = false;
    dom.sidebar.classList.remove('open');
    dom.scrim.classList.remove('visible');
    dom.btnOpenSidebar.setAttribute('aria-expanded', 'false');
    window.setTimeout(() => {
      if (!state.drawerOpen) dom.scrim.hidden = true;
    }, 220);
  }

  function autoResizeTextarea() {
    const ta = dom.promptInput;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(132, Math.max(44, ta.scrollHeight))}px`;
  }

  function updateComposerState() {
    const hasSession = Boolean(state.activeSessionId);
    const hasText = dom.promptInput.value.trim().length > 0 || state.pendingFiles.length > 0;
    dom.promptInput.disabled = !hasSession;
    mic.disabled = !hasSession;
    dom.promptInput.placeholder = !hasSession
      ? 'Start or select a session first…'
      : getActiveJob()
        ? 'Steer the agent while it works…'
        : `Message ${state.activeSession ? state.activeSession.agent : 'agent'}…`;
    dom.btnSendPrompt.disabled = !hasSession || !hasText || state.submittingPrompt;
  }

  function isChatNearBottom() {
    const sc = dom.chatScroll;
    return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 90;
  }

  function updateScrollBottomVisibility() {
    if (!dom.btnScrollBottom) return;
    const sc = dom.chatScroll;
    const canScroll = sc.scrollHeight - sc.clientHeight > 40;
    const awayFromBottom = sc.scrollHeight - sc.scrollTop - sc.clientHeight > 140;
    dom.btnScrollBottom.hidden = !canScroll || !awayFromBottom;
  }

  function scrollChatToBottom(instant) {
    window.requestAnimationFrame(() => {
      dom.chatScroll.scrollTo({
        top: dom.chatScroll.scrollHeight,
        behavior: instant ? 'auto' : 'smooth',
      });
      updateScrollBottomVisibility();
    });
  }

  function syncVisualViewport() {
    const vv = window.visualViewport;
    if (!vv) return;
    document.documentElement.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
    if (document.activeElement === dom.promptInput && isChatNearBottom()) {
      scrollChatToBottom(true);
    }
  }

  /* -------------------------------------------------------------------------
   * Event Listeners
   * ------------------------------------------------------------------------- */
  function bindEvents() {
    dom.btnOpenSidebar.addEventListener('click', openDrawer);
    dom.btnCloseSidebar.addEventListener('click', closeDrawer);
    dom.scrim.addEventListener('click', closeDrawer);

    dom.btnNewSession.addEventListener('click', openNewSessionModal);
    dom.btnNewSessionTop.addEventListener('click', openNewSessionModal);
    dom.btnRefreshSessions.addEventListener('click', refreshSessionsList);
    dom.btnOpenResultsSidebar.addEventListener('click', () => {
      closeDrawer();
      setActiveTab('results');
    });

    dom.btnConnPill.addEventListener('click', () => {
      reconcileAndReconnect();
    });

    dom.btnBannerRetry.addEventListener('click', () => {
      if (state.banner && typeof state.banner.onAction === 'function') {
        state.banner.onAction();
      } else {
        reconcileAndReconnect();
      }
    });
    dom.btnBannerDismiss.addEventListener('click', hideBanner);

    dom.btnJumpApprovals.addEventListener('click', () => setActiveTab('approvals'));

    if (dom.btnScrollBottom) {
      dom.btnScrollBottom.addEventListener('click', () => scrollChatToBottom(false));
    }
    if (dom.chatScroll) {
      dom.chatScroll.addEventListener('scroll', updateScrollBottomVisibility, { passive: true });
    }

    dom.tabButtons.forEach((btn) => {
      btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
    });

    dom.btnCancelJob.addEventListener('click', handleCancelJob);

    dom.btnComposerOptions.addEventListener('click', () => {
      const next = dom.composerMetaRow.hidden;
      dom.composerMetaRow.hidden = !next;
      dom.btnComposerOptions.setAttribute('aria-expanded', String(next));
    });

    dom.promptInput.addEventListener('input', () => {
      autoResizeTextarea();
      updateComposerState();
    });

    dom.promptInput.addEventListener('keydown', (ev) => {
      // Desktop: Enter sends, Shift+Enter inserts newline. Mobile soft keyboards handle enterkeyhint.
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing && window.innerWidth >= 900) {
        ev.preventDefault();
        dom.promptForm.requestSubmit();
      }
    });

    dom.promptForm.addEventListener('submit', handleSendPrompt);

    dom.btnRefreshApprovals.addEventListener('click', loadApprovals);
    dom.btnRefreshDiff.addEventListener('click', () => loadDiff(true));
    dom.btnRefreshTerminal.addEventListener('click', () => loadTerminal(true));
    dom.btnCopyTerminal.addEventListener('click', () => copyText(state.terminal.output || '', 'Terminal output copied'));
    dom.terminalForm.addEventListener('submit', handleTerminalCommand);
    dom.btnRefreshResults.addEventListener('click', () => loadResults(true));

    // New session modal
    dom.btnCloseNewSession.addEventListener('click', closeNewSessionModal);
    dom.modalNewSession.addEventListener('click', (ev) => {
      if (ev.target === dom.modalNewSession) closeNewSessionModal();
    });
    dom.selectModel.addEventListener('change', () => {
      state.form.model = dom.selectModel.value;
    });
    dom.modePickerPills.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.choice-pill[data-mode]');
      if (!btn) return;
      state.form.mode = btn.dataset.mode;
      renderNewSessionModal();
    });
    dom.newSessionForm.addEventListener('submit', handleCreateSession);
    dom.btnAttach.addEventListener('click', () => dom.fileInput.click());
    dom.btnCreateProject.addEventListener('click', () => void handleCreateProject());
    dom.newProjectName.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        void handleCreateProject();
      }
    });
    dom.fileInput.addEventListener('change', () => void handleFilesPicked());
    dom.btnRefreshUsage.addEventListener('click', () => void loadUsage(true));

    // Artifact modal
    dom.btnCloseArtifact.addEventListener('click', closeArtifactModal);
    dom.modalArtifact.addEventListener('click', (ev) => {
      if (ev.target === dom.modalArtifact) closeArtifactModal();
    });

    // Global escape key closes modals/drawer
    document.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Escape') return;
      if (!dom.modalArtifact.hidden) closeArtifactModal();
      else if (!dom.modalNewSession.hidden) closeNewSessionModal();
      else if (state.drawerOpen) closeDrawer();
      else if (!$('tool-tabs').hidden) showTools(false);
      else if (state.activeTab !== 'chat') returnToChat();
      else document.querySelector('.session-meter').open=false;
    });

    // Network & foreground reconnect hooks
    window.addEventListener('online', () => {
      reconcileAndReconnect();
    });
    window.addEventListener('offline', () => {
      closeStream();
      setConnState('disconnected');
      showBanner('You are offline. Reconnect when your network returns.', {
        tone: 'warn',
        actionLabel: 'Reconnect',
        onAction: () => reconcileAndReconnect(),
      });
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.activeSessionId) {
        if (state.connState !== 'connected') {
          reconcileAndReconnect();
        }
      }
    });

    // Mobile soft keyboard viewport syncing
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', syncVisualViewport);
      syncVisualViewport();
    }
  }

  /* -------------------------------------------------------------------------
   * Init
   * ------------------------------------------------------------------------- */
  bindEvents();
  bootstrap();
})();

/// Typed views over the Coding API JSON (see ~/coding-api-contract.txt). Parsing is lenient: a missing
/// or oddly typed field falls back to an empty value instead of throwing, so a newer server doesn't crash the tab.
library;
import 'dart:convert';

String _s(Object? v, [String fallback = '']) => v == null ? fallback : v.toString();
String? _ns(Object? v) => v?.toString();
bool _b(Object? v) => v == true;
List<Map<String, dynamic>> _list(Object? v) => v is List ? v.whereType<Map>().map((e) => e.cast<String, dynamic>()).toList() : const [];

class CodingUser {
  const CodingUser({required this.login, this.name});
  final String login;
  final String? name;
  factory CodingUser.fromJson(Map<String, dynamic> j) => CodingUser(login: _s(j['login']), name: _ns(j['name']));
  String get display => (name?.isNotEmpty ?? false) ? name! : login;
}

class Project {
  const Project({required this.id, required this.name, this.branch, this.dirty = false, this.external = false, this.reason});
  final String id;
  final String name;
  final String? branch;
  final bool dirty;
  final bool external;
  final String? reason;
  factory Project.fromJson(Map<String, dynamic> j) => Project(
    id: _s(j['id']),
    name: _s(j['name'], _s(j['id'])),
    branch: _ns(j['branch']),
    dirty: _b(j['dirty']),
    external: _b(j['external']),
    reason: _ns(j['reason']),
  );
}

class AgentModel {
  const AgentModel(this.id, this.name);
  final String id;
  final String name;
}

class Agent {
  const Agent({required this.id, required this.name, required this.available, required this.models, required this.defaultModel, this.reason});
  final String id;
  final String name;
  final bool available;
  final List<AgentModel> models;
  final String defaultModel;
  final String? reason;
  factory Agent.fromJson(Map<String, dynamic> j) => Agent(
    id: _s(j['id']),
    name: _s(j['name'], _s(j['id'])),
    available: _b(j['available']),
    models: [for (final m in _list(j['models'])) AgentModel(_s(m['id']), _s(m['name'], _s(m['id'])))],
    defaultModel: _s(j['defaultModel']),
    reason: _ns(j['reason']),
  );

  String modelName(String id) => models.where((m) => m.id == id).map((m) => m.name).firstOrNull ?? id;
}

class Session {
  const Session({
    required this.id,
    required this.project,
    required this.agent,
    required this.model,
    required this.title,
    required this.mode,
    required this.status,
    this.createdAt,
    this.updatedAt,
    this.worktreeBranch,
  });
  final String id;
  final String project;
  final String agent;
  final String model;
  final String title;
  final String mode;
  final String status;
  final DateTime? createdAt;
  final DateTime? updatedAt;
  final String? worktreeBranch;
  factory Session.fromJson(Map<String, dynamic> j) => Session(
    id: _s(j['id']),
    project: _s(j['project']),
    agent: _s(j['agent']),
    model: _s(j['model']),
    title: _s(j['title']),
    mode: _s(j['mode'], 'ask'),
    status: _s(j['status']),
    createdAt: DateTime.tryParse(_s(j['created_at'])),
    updatedAt: DateTime.tryParse(_s(j['updated_at'])),
    worktreeBranch: _ns(j['worktree_branch']),
  );
  Session withMode(String m) => Session(
    id: id,
    project: project,
    agent: agent,
    model: model,
    title: title,
    mode: m,
    status: status,
    createdAt: createdAt,
    updatedAt: updatedAt,
    worktreeBranch: worktreeBranch,
  );
}

/// A file picked to send with a prompt.
class OutgoingFile {
  OutgoingFile(this.name, this.mime, this.bytes);
  final String name;
  final String mime;
  final List<int> bytes;
  bool get isImage => mime.startsWith('image/');
  Map<String, dynamic> toJson() => {'name': name, 'mime': mime, 'data': base64Encode(bytes)};
}

class SentMessage {
  const SentMessage(this.job, this.steered);
  final Job job;
  /// "added" (into the running turn), "interrupted" (current turn stopped, this runs next) or null (queued/started).
  final String? steered;
}

class UsageMeter {
  const UsageMeter({required this.label, this.usedPercent, this.detail, this.resetsAt});
  final String label;
  final double? usedPercent;
  final String? detail;
  final DateTime? resetsAt;
  factory UsageMeter.fromJson(Map<String, dynamic> j) => UsageMeter(
    label: _s(j['label']),
    usedPercent: j['usedPercent'] is num ? (j['usedPercent'] as num).toDouble() : null,
    detail: _ns(j['detail']),
    resetsAt: DateTime.tryParse(_s(j['resetsAt'])),
  );
}

class AgentUsage {
  const AgentUsage({required this.agent, required this.ok, this.account, this.plan, this.meters = const [], this.note, this.error, this.checkedAt});
  final String agent;
  final bool ok;
  final String? account;
  final String? plan;
  final List<UsageMeter> meters;
  final String? note;
  final String? error;
  final DateTime? checkedAt;
  String get name => const {'antigravity': 'Antigravity', 'cursor': 'Cursor'}[agent] ?? agent;
  factory AgentUsage.fromJson(Map<String, dynamic> j) => AgentUsage(
    agent: _s(j['agent']),
    ok: j['ok'] == true,
    account: _ns(j['account']),
    plan: _ns(j['plan']),
    meters: [for (final m in _list(j['meters'])) UsageMeter.fromJson(m)],
    note: _ns(j['note']),
    error: _ns(j['error']),
    checkedAt: DateTime.tryParse(_s(j['checkedAt'])),
  );
}

/// Session permission modes, as the server names them.
enum PermissionMode {
  ask('ask', 'Ask', 'Every edit and command asks you first. Reads inside the project don\'t ask.'),
  edits('edits', 'Allow edits', 'File edits inside this project run without asking. Commands, deletes and network access still ask.'),
  auto(
    'auto',
    'Approve for me',
    'Everything runs without asking, including git push, rm -rf, deploy and cloud commands, sudo or ssh, credential files and changes outside the project. Use it to let agents keep working while you are away.',
  );
  const PermissionMode(this.wire, this.label, this.explain);
  final String wire;
  final String label;
  final String explain;
  static PermissionMode of(String? wire) => values.where((m) => m.wire == wire).firstOrNull ?? ask;
}

class Job {
  const Job({required this.id, required this.sessionId, required this.prompt, required this.status, this.error});
  final String id;
  final String sessionId;
  final String prompt;
  final String status;
  final String? error;
  factory Job.fromJson(Map<String, dynamic> j) =>
      Job(id: _s(j['id']), sessionId: _s(j['session_id']), prompt: _s(j['prompt']), status: _s(j['status']), error: _ns(j['error']));
  Job withStatus(String s) => Job(id: id, sessionId: sessionId, prompt: prompt, status: s, error: error);

  /// Queued or running: cancel is possible.
  bool get active => status == 'queued' || status == 'running';
}

class Approval {
  const Approval({
    required this.id,
    required this.sessionId,
    required this.jobId,
    required this.kind,
    required this.title,
    required this.detail,
    required this.risk,
    required this.status,
    this.rememberable = false,
    this.scopeLabel = '',
    this.scopeReason = '',
    this.decision,
  });
  final String id;
  final String sessionId;
  final String? jobId;
  final String kind;
  final String title;
  final String detail;
  final String risk;
  final String status;

  /// The server can remember this exact action for the session ("Always approve"). Only then is the button shown.
  final bool rememberable;

  /// Exactly what "Always approve" covers, written by the server (e.g. "Agent command exactly `npm test` in the session folder").
  final String scopeLabel;

  /// Why only "Approve once" is offered, when not rememberable.
  final String scopeReason;

  /// once | always | grant (auto-approved by an earlier "Always approve") | deny, or null while pending.
  final String? decision;

  factory Approval.fromJson(Map<String, dynamic> j) {
    final scope = j['scope'] is Map ? (j['scope'] as Map).cast<String, dynamic>() : const <String, dynamic>{};
    return Approval(
      id: _s(j['id']),
      sessionId: _s(j['session_id']),
      jobId: _ns(j['job_id']),
      kind: _s(j['kind']),
      title: _s(j['title'], 'Approval needed'),
      detail: _s(j['detail']),
      risk: _s(j['risk']),
      status: _s(j['status'], 'pending'),
      rememberable: _b(scope['rememberable']),
      scopeLabel: _s(scope['label']),
      scopeReason: _s(scope['reason']),
      decision: _ns(j['decision']),
    );
  }
  bool get pending => status == 'pending';
  Approval withStatus(String s, {String? decision}) => Approval(
    id: id,
    sessionId: sessionId,
    jobId: jobId,
    kind: kind,
    title: title,
    detail: detail,
    risk: risk,
    status: s,
    rememberable: rememberable,
    scopeLabel: scopeLabel,
    scopeReason: scopeReason,
    decision: decision ?? this.decision,
  );
}

/// The owner's choice on an approval card. [once] is sent as "approve".
enum ApprovalDecision {
  once('approve'),
  always('always'),
  deny('deny');

  const ApprovalDecision(this.wire);
  final String wire;
}

/// A remembered "Always approve" for one exact action in one session.
class Grant {
  const Grant({required this.id, required this.sessionId, required this.kind, required this.label, this.uses = 0});
  final String id;
  final String sessionId;
  final String kind;
  final String label;
  final int uses;
  factory Grant.fromJson(Map<String, dynamic> j) => Grant(
    id: _s(j['id']),
    sessionId: _s(j['session_id']),
    kind: _s(j['kind']),
    label: _s(j['label']),
    uses: j['uses'] is num ? (j['uses'] as num).toInt() : 0,
  );
}

class CodingEvent {
  const CodingEvent({required this.seq, required this.type, required this.data, this.ts, this.jobId});
  final int seq;
  final String type;

  /// A JSON object or a plain string, as sent.
  final Object? data;
  final String? ts;
  final String? jobId;
  factory CodingEvent.fromJson(Map<String, dynamic> j) => CodingEvent(
    seq: j['seq'] is num ? (j['seq'] as num).toInt() : int.tryParse(_s(j['seq'])) ?? 0,
    type: _s(j['type'], 'unknown'),
    data: j['data'],
    ts: _ns(j['ts']),
    jobId: _ns(j['job_id']),
  );

  Map<String, dynamic> get map => data is Map ? (data as Map).cast<String, dynamic>() : const {};

  /// `data[key]` as a string, or the whole data when it is a plain string and key is 'text'.
  String? field(String key) {
    if (data is String) return key == 'text' || key == 'message' ? data as String : null;
    final v = map[key];
    return v?.toString();
  }
}

class SessionDetail {
  const SessionDetail({required this.session, required this.jobs, required this.events, required this.approvals, this.grants = const []});
  final Session session;
  final List<Job> jobs;
  final List<CodingEvent> events;
  final List<Approval> approvals;
  final List<Grant> grants;
  factory SessionDetail.fromJson(Map<String, dynamic> j) => SessionDetail(
    session: Session.fromJson((j['session'] as Map).cast<String, dynamic>()),
    jobs: [for (final x in _list(j['jobs'])) Job.fromJson(x)],
    events: [for (final x in _list(j['events'])) CodingEvent.fromJson(x)],
    approvals: [for (final x in _list(j['approvals'])) Approval.fromJson(x)],
    grants: [for (final x in _list(j['grants'])) Grant.fromJson(x)],
  );
}

class Bootstrap {
  const Bootstrap({required this.user, required this.csrf, required this.projects, required this.agents, required this.sessions, this.lastMode});
  final CodingUser user;
  final String csrf;
  final List<Project> projects;
  final List<Agent> agents;
  final List<Session> sessions;
  /// The mode last picked on the server (new session or switch), used as the next session's default.
  final String? lastMode;
  factory Bootstrap.fromJson(Map<String, dynamic> j) => Bootstrap(
    user: CodingUser.fromJson(j['user'] is Map ? (j['user'] as Map).cast<String, dynamic>() : const {}),
    csrf: _s(j['csrf']),
    projects: [for (final x in _list(j['projects'])) Project.fromJson(x)],
    agents: [for (final x in _list(j['agents'])) Agent.fromJson(x)],
    sessions: [for (final x in _list(j['sessions'])) Session.fromJson(x)],
    lastMode: j['prefs'] is Map ? _ns((j['prefs'] as Map)['mode']) : null,
  );
}

class DiffFile {
  const DiffFile(this.path, this.status);
  final String path;
  final String status;
}

class DiffInfo {
  const DiffInfo({required this.branch, required this.files, required this.diff, this.worktree});
  final String branch;
  final List<DiffFile> files;
  final String diff;
  final String? worktree;
  factory DiffInfo.fromJson(Map<String, dynamic> j) => DiffInfo(
    branch: _s(j['branch']),
    files: [for (final f in _list(j['files'])) DiffFile(_s(f['path']), _s(f['status']))],
    diff: _s(j['diff']),
    worktree: _ns(j['worktree']),
  );
}

class Artifact {
  const Artifact({required this.id, required this.label, required this.mime, required this.url});
  final String id;
  final String label;
  final String mime;
  final String url;
  bool get isText => mime.startsWith('text/') || mime.contains('json') || mime.contains('xml');
  bool get isImage => mime.startsWith('image/');
}

class ResultItem {
  const ResultItem({required this.id, required this.title, required this.status, required this.summary, required this.artifacts});
  final String id;
  final String title;
  final String status;
  final String summary;
  final List<Artifact> artifacts;
  factory ResultItem.fromJson(Map<String, dynamic> j) => ResultItem(
    id: _s(j['id']),
    title: _s(j['title']),
    status: _s(j['status']),
    summary: _s(j['summary']),
    artifacts: [for (final a in _list(j['artifacts'])) Artifact(id: _s(a['id']), label: _s(a['label'], _s(a['id'])), mime: _s(a['mime']), url: _s(a['url']))],
  );
}

class TerminalInfo {
  const TerminalInfo({required this.output, required this.available, this.reason});
  final String output;
  final bool available;
  final String? reason;
  factory TerminalInfo.fromJson(Map<String, dynamic> j) => TerminalInfo(output: _s(j['output']), available: _b(j['available']), reason: _ns(j['reason']));
}

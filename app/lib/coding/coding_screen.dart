import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../ui/pressable.dart';
import '../ui/theme.dart';
import '../ui/widgets.dart';
import 'client.dart';
import 'coding_widgets.dart';
import 'controller.dart';
import 'endpoint_sheet.dart';
import 'models.dart';
import 'results_screen.dart';
import 'session_screen.dart';

/// The Coding tab: connection status, project/agent/model picker, new session, results and session history.
class CodingScreen extends StatefulWidget {
  const CodingScreen({super.key, this.controller});

  /// Injected in tests; otherwise the screen makes and owns one.
  final CodingController? controller;
  @override
  State<CodingScreen> createState() => CodingScreenState();
}

class CodingScreenState extends State<CodingScreen> with WidgetsBindingObserver {
  late final CodingController c = widget.controller ?? CodingController();
  final _title = TextEditingController();
  bool _worktree = false;
  bool _creating = false;
  String? _createError;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    c.start();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _title.dispose();
    if (widget.controller == null) c.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused) c.pause();
    if (state == AppLifecycleState.resumed) c.resume();
  }

  /// Called by the shell when the tab is opened again.
  Future<void> load() => c.refresh();

  Future<void> _create() async {
    setState(() => (_creating = true, _createError = null));
    try {
      final s = await c.createSession(title: _title.text, worktree: _worktree);
      if (!mounted) return;
      _title.clear();
      setState(() => _creating = false);
      _openSession(s);
    } on CodingException catch (e) {
      if (mounted) setState(() => (_creating = false, _createError = e.message));
    }
  }

  Future<void> _openSession(Session s) async {
    final state = c.openSession(s.id);
    await Navigator.of(context).push(MaterialPageRoute(builder: (_) => SessionScreen(state: state, controller: c)));
    if (c.open == state) await c.closeSession();
  }

  Future<void> _pickProject() async {
    final v = await showPicker<String>(
      context,
      title: 'Project',
      selected: c.projectId,
      options: [
        for (final p in c.projects)
          PickOption(p.id, p.name, note: [p.branch, if (p.dirty) 'uncommitted changes', if (p.external) 'external', ?p.reason].whereType<String>().join(' · ')),
      ],
    );
    if (v != null) c.pickProject(v);
  }

  Future<void> _pickAgent() async {
    final v = await showPicker<String>(
      context,
      title: 'Agent',
      selected: c.agentId,
      options: [for (final a in c.agents) PickOption(a.id, a.name, enabled: a.available, note: a.available ? null : (a.reason ?? 'Not available'))],
    );
    if (v != null) c.pickAgent(v);
  }

  Future<void> _pickModel() async {
    final a = c.agent;
    if (a == null) return;
    final v = await showPicker<String>(
      context,
      title: '${a.name} model',
      selected: c.modelId,
      options: [for (final m in a.models) PickOption(m.id, m.name, note: m.id == a.defaultModel ? 'Default' : null)],
    );
    if (v != null) c.pickModel(v);
  }

  Future<void> _pickMode() async {
    final v = await showPicker<PermissionMode>(
      context,
      title: 'Permission mode',
      selected: c.mode,
      options: [for (final m in PermissionMode.values) PickOption(m, m.label, note: m.explain)],
    );
    if (v != null) c.pickMode(v);
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: c,
    builder: (context, _) {
      final connected = c.conn == Conn.connected;
      return PageList(
        onRefresh: c.refresh,
        children: [
          PageTitle(
            'Coding',
            trailing: RoundIconButton(icon: Icons.tune_rounded, label: 'Coding connection', onTap: () => showEndpointSheet(context, c)),
          ),
          const SizedBox(height: 16),
          _status(),
          if (connected) ...[const SizedBox(height: Space.gap), _newSession(), const SizedBox(height: Space.gap), _resultsCard(), ..._history()],
        ],
      );
    },
  );

  Widget _status() {
    final connected = c.conn == Conn.connected;
    return SurfaceCard(
      onTap: () => showEndpointSheet(context, c),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          ConnectionLine(controller: c),
          if (!connected && c.conn != Conn.connecting) ...[
            const SizedBox(height: 12),
            if (c.conn == Conn.offline)
              Text('Turn on Tailscale on this phone, then retry. Tap here for setup help.', style: AppText.label)
            else if (c.connError != null)
              Text(c.connError!, style: AppText.label.copyWith(color: errorRed)),
            const SizedBox(height: 12),
            PillButton('Retry', icon: Icons.refresh_rounded, onTap: c.connect),
          ],
        ],
      ),
    );
  }

  Widget _newSession() {
    final a = c.agent;
    final p = c.project;
    final ready = p != null && a != null && a.available && c.modelId != null;
    return HeroCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('New session', style: AppText.title),
          const SizedBox(height: 12),
          PickerRow(
            label: 'Project',
            value: p?.name ?? (c.projects.isEmpty ? 'No projects on the server' : 'Pick a project'),
            note: p == null ? null : [p.branch, if (p.dirty) 'uncommitted changes', ?p.reason].whereType<String>().join(' · '),
            onTap: c.projects.isEmpty ? null : _pickProject,
          ),
          const SizedBox(height: 8),
          PickerRow(
            label: 'Agent',
            value: a?.name ?? 'No agents',
            note: a != null && !a.available ? (a.reason ?? 'Not available') : null,
            onTap: c.agents.isEmpty ? null : _pickAgent,
          ),
          const SizedBox(height: 8),
          PickerRow(label: 'Model', value: a == null || c.modelId == null ? '—' : a.modelName(c.modelId!), onTap: a == null ? null : _pickModel),
          const SizedBox(height: 8),
          PickerRow(label: 'Permissions', value: c.mode.label, onTap: _pickMode),
          const SizedBox(height: 8),
          TextField(
            controller: _title,
            style: AppText.body.copyWith(fontSize: 16),
            decoration: const InputDecoration(hintText: 'Title (optional)', fillColor: Palette.page),
          ),
          const SizedBox(height: 4),
          MergeSemantics(
            child: Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('Separate worktree', style: AppText.bodyStrong),
                      Text('Work on a new branch, away from your checkout', style: AppText.label),
                    ],
                  ),
                ),
                Switch(
                  value: _worktree,
                  activeTrackColor: Palette.text,
                  onChanged: (v) {
                    HapticFeedback.selectionClick();
                    setState(() => _worktree = v);
                  },
                ),
              ],
            ),
          ),
          const SizedBox(height: 8),
          if (_createError != null) Padding(padding: const EdgeInsets.only(bottom: 8), child: Text(_createError!, style: AppText.label.copyWith(color: errorRed))),
          PillButton('Start session', icon: Icons.play_arrow_rounded, busy: _creating, onTap: ready ? _create : null),
        ],
      ),
    );
  }

  Widget _resultsCard() => SurfaceCard(
    onTap: () => Navigator.of(context).push(MaterialPageRoute(builder: (_) => ResultsScreen(controller: c))),
    child: Row(
      children: [
        const Icon(Icons.inventory_2_outlined, color: Palette.text),
        const SizedBox(width: 12),
        Expanded(child: Text('Results', style: AppText.bodyStrong)),
        const Icon(Icons.chevron_right_rounded, color: Palette.secondary),
      ],
    ),
  );

  List<Widget> _history() => [
    const SizedBox(height: Space.section),
    Text('History', style: AppText.title),
    const SizedBox(height: 8),
    if (c.sessions.isEmpty) Text('No sessions yet.', style: AppText.label),
    for (final s in c.sessions)
      Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: SurfaceCard(
          onTap: () => _openSession(s),
          child: Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(s.title.isEmpty ? 'Untitled session' : s.title, style: AppText.bodyStrong, maxLines: 2, overflow: TextOverflow.ellipsis),
                    const SizedBox(height: 2),
                    Text(
                      [s.project, _agentLabel(s), ago(s.updatedAt ?? s.createdAt)].where((x) => x.isNotEmpty).join(' · '),
                      style: AppText.label,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              StatusChip(s.status),
            ],
          ),
        ),
      ),
  ];

  String _agentLabel(Session s) {
    final a = c.agents.where((a) => a.id == s.agent).firstOrNull;
    return a == null ? '${s.agent} ${s.model}'.trim() : '${a.name} ${a.modelName(s.model)}';
  }
}
